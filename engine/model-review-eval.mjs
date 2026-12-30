// redlight-engine 模型复核回测：对留出集「引擎 miss 的正例 + 全部负例」跑真实 LLM 复核（ctx.llm 同款调用）。
// 统计：① 模型补漏召回（引擎漏掉的委婉软文，模型能否补中）② 模型误报（引擎判干净的负例，模型是否误补）。
// 用法：node engine/model-review-eval.mjs [--limit N]（N 限制请求数，调试用）
// 依赖：~/.dsh/.credentials.yaml 里的 DEEPSEEK_API_KEY；网络可达 api.deepseek.com。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { analyzeConversation, runModelReview, mergeModelReview } from './engine.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const signals = JSON.parse(readFileSync(join(__dirname, 'signals.json'), 'utf8'))
const holdout = JSON.parse(readFileSync(join(__dirname, 'eval-holdout.json'), 'utf8'))

// 读 API key（与 DSH 引擎一致：~/.dsh/.credentials.yaml，DEEPSEEK_API_KEY）
let apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  try {
    const cred = readFileSync(join(process.env.HOME || '/home/dsh', '.dsh', '.credentials.yaml'), 'utf8')
    apiKey = (cred.match(/DEEPSEEK_API_KEY:\s*(\S+)/) || [])[1]
  } catch { /* 读不到就走 env */ }
}
if (!apiKey) { console.error('❌ 未找到 DEEPSEEK_API_KEY（~/.dsh/.credentials.yaml 或环境变量）'); process.exit(1) }

const MODEL = 'deepseek-flash'
const BASE = 'https://api.deepseek.com/anthropic/v1/messages'

// HTTP 封装：把 runModelReview 期望的 llm.stream(opts) 接到 DeepSeek Messages API 的 SSE。
function httpLlm() {
  return {
    async *stream(opts) {
      const body = {
        model: opts.model,
        system: opts.system,
        messages: opts.messages,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature ?? 0,
        stream: true,
        thinking: { type: 'enabled' },
        output_config: { effort: 'high' },
      }
      const res = await fetch(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}: ${t.slice(0, 200)}`)
      }
      const decoder = new TextDecoder()
      let buf = ''
      let stopReason = ''
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          let ev
          try { ev = JSON.parse(data) } catch { continue }
          if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
            yield { type: 'text-delta', index: ev.index ?? 0, text: ev.delta.text }
          } else if (ev.type === 'message_delta') {
            stopReason = (ev.delta && ev.delta.stop_reason) || stopReason
          } else if (ev.type === 'message_stop') {
            yield { type: 'finish', reason: { kind: stopReason === 'max_tokens' ? 'error' : 'stop' } }
          }
        }
      }
    },
  }
}

const RANK = { green: 0, yellow: 1, amber: 2, red: 3 }
function actualBySignal(items) {
  const m = new Map()
  for (const it of items) {
    const prev = m.get(it.signal)
    if (prev === undefined || RANK[it.level] > RANK[prev]) m.set(it.signal, it.level)
  }
  return m
}

const llm = httpLlm()
const limitIdx = process.argv.indexOf('--limit')
const limit = limitIdx >= 0 ? parseInt(process.argv[limitIdx + 1], 10) : Infinity

// 冒烟：1 个请求验证连通 + body 格式
const smoke = await runModelReview(llm, { provider: 'deepseek-official', model: MODEL }, signals, '冒烟测试', [])
  .catch((e) => { console.error('❌ 冒烟失败：', e.message); process.exit(1) })
console.log('冒烟 OK（supplements/challenges 数）:', JSON.stringify(smoke))

let missedPos = 0, recovered = 0, negCount = 0, modelFp = 0, reqs = 0
const missDetail = []
const fpDetail = []

for (const c of holdout.cases) {
  if (reqs >= limit) break
  const report = analyzeConversation(signals, c.messages)
  const actual = actualBySignal(report.items)
  const text = c.messages.map((m) => m.text).join('\n')

  if (c.kind === 'positive') {
    const exp = c.expect || []
    const ok = exp.every((e) => { const lv = actual.get(e.signal); return lv !== undefined && RANK[lv] >= RANK[e.level] })
    if (ok) continue                    // 引擎已命中，模型复核无意义，跳过
    missedPos++
    reqs++
    const review = await runModelReview(llm, { provider: 'deepseek-official', model: MODEL }, signals, text, report.items)
    const merged = mergeModelReview(report.items, (review && review.supplements) || [], signals)
    const mergedActual = actualBySignal(merged)
    const nowOk = exp.every((e) => { const lv = mergedActual.get(e.signal); return lv !== undefined && RANK[lv] >= RANK[e.level] })
    const modelAdd = [...mergedActual].filter(([s]) => !actual.has(s)).map(([s, l]) => `${s}:${l}`).join(',')
    if (nowOk) { recovered++; missDetail.push(`✓ ${c.id} 补中 | 模型补 ${modelAdd} | ${c.label}`) }
    else missDetail.push(`✗ ${c.id} 未补中 | 模型补 ${modelAdd || '（无）'} | ${c.label}`)
  } else {
    negCount++
    reqs++
    const review = await runModelReview(llm, { provider: 'deepseek-official', model: MODEL }, signals, text, [])
    const merged = mergeModelReview([], (review && review.supplements) || [], signals)
    if (merged.length > 0) { modelFp++; fpDetail.push(`✗ ${c.id} 误补 ${merged.map((m) => `${m.signal}:${m.level}`).join(',')} | ${c.label}`) }
  }
  process.stderr.write(`\r请求 ${reqs}${limit !== Infinity ? '/' + limit : ''}…`)
}

console.log('')
console.log('=== 模型复核回测（留出集）===')
console.log(`引擎 miss 正例 ${missedPos} | 模型补漏 ${recovered}/${missedPos} = ${missedPos ? (recovered / missedPos * 100).toFixed(1) : '—'}%`)
console.log(`负例 ${negCount} | 模型误报 ${modelFp}/${negCount} = ${negCount ? (modelFp / negCount * 100).toFixed(1) : '—'}%`)
console.log('--- miss 正例明细 ---')
for (const d of missDetail) console.log(d)
console.log('--- 负例误报明细 ---')
for (const d of fpDetail) console.log(d)
console.log('')
