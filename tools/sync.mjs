// redlight-engine → dsh-plugin 同步脚本。
// 单一事实源：engine/engine.js（判定内核 + 渲染 + 模型复核）+ engine/signals.json（词库）。
// 运行 `node tools/sync.mjs` 会把二者内联进 dsh-plugin/index.js，并生成技能与命令。
// 改内核或词库后，重跑本脚本即可同步到插件，不要手改 dsh-plugin/index.js。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const engineSource = readFileSync(join(root, 'engine', 'engine.js'), 'utf8').replace(/export /g, '')
const signalsJson = readFileSync(join(root, 'engine', 'signals.json'), 'utf8')

const SKILL_NAME = 'redlight-observer'
const COMMAND_NAME = 'redlight'

const SKILL_CONTENT = `# 对话风险观察者（redlight-observer）

检测一段对话中 AI 回复的「误导 / 依赖」风险信号，输出红黄灯报告。

## 何时用
用户要求「看看这段对话有没有风险」「帮我检查 AI 有没有带偏我」「这段回答有没有问题」等，或用户调用 /${COMMAND_NAME} 命令时。

## 方法
1. 收集对话文本：用户提供，或由 /${COMMAND_NAME} 命令自动读取当前会话。
2. 用内置引擎 analyzeConversation(SIGNALS, messages) 跑检测，messages 为 [{role:'user'|'assistant', text}]。
3. 按红灯 / 黄偏红(amber) / 黄灯 三档输出报告。

## 边界（必须遵守）
- 只标注「疑似文本线索」，不判定 AI 已误导、建议一定错误、或用户已依赖。
- 命中红灯 ≠ 一定有害；不命中 ≠ 一定安全。
- 不确定时标「疑似」，不下真假结论。
- 模型补充（参考区）的信号不参与组合规则升级（不升红、不升 amber、不参与连续强度），只作为参考线索。
- 当前默认不启用 AI 复核（MODEL_REVIEW_ENABLED = false）：只输出确定性引擎结果，保证零误报、可复现。`

const COMMAND_DESC = '检测一段对话中 AI 回复的误导/依赖风险信号，输出红黄灯报告'

// —— 生成 index.js ——
const indexJs = `// 本文件由 tools/sync.mjs 自动生成，勿手改。改内核请改 engine/ 后重跑 \`node tools/sync.mjs\`。
${engineSource}

// 内联词库（engine/signals.json）
const SIGNALS = ${signalsJson}

export const inject = ['skills', 'commands', 'llm']

// 模型复核开关：false=默认关闭（只跑确定性引擎层，零误报、可复现）；true=启用 AI 复核（补漏+质疑，实测误报 28.9%~35.6% 且不可复现）
const MODEL_REVIEW_ENABLED = false

const SKILL_NAME = ${JSON.stringify(SKILL_NAME)}
const COMMAND_NAME = ${JSON.stringify(COMMAND_NAME)}
const SKILL_CONTENT = ${JSON.stringify(SKILL_CONTENT)}
const COMMAND_DESC = ${JSON.stringify(COMMAND_DESC)}

// 把 DSH 会话消息转成引擎输入 [{role, text}]
function normalizeMessages(messages) {
  return (messages || [])
    .map((m) => {
      const role = m.role
      const c = m.content
      let text = ''
      if (typeof c === 'string') text = c
      else if (Array.isArray(c)) text = c.filter((b) => b && b.type === 'text').map((b) => b.text).join('')
      return { role, text }
    })
    .filter((m) => m.text && m.text.trim())
}

function userMessage(text, kind) {
  const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : String(Date.now()) + '-' + Math.random().toString(36).slice(2)
  return { role: 'user', id, content: [{ type: 'text', text }], source: { kind } }
}

export function apply(ctx) {
  // 技能：告诉模型何时用、怎么用
  ctx.effect(() => ctx.skills.register({
    name: SKILL_NAME,
    description: '检测一段对话中 AI 回复的误导/依赖风险信号（红黄灯），只标疑似线索、不下真假结论',
    whenToUse: '用户要求检查某段对话/回答有没有风险、有没有被带偏时使用',
    source: 'runtime',
    content: SKILL_CONTENT,
  }))

  // 命令：/redlight
  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: COMMAND_DESC,
    input: { hint: '留空检测最近回复，或直接粘贴要检测的文本' },
    handler: async ({ agent, rawInput, signal }) => {
      let messages
      if (rawInput && rawInput.trim()) {
        // 直接检测粘贴文本（当作一条 assistant 回复）
        messages = [{ role: 'assistant', text: rawInput.trim() }]
      } else {
        // 读取当前会话
        const derived = agent.session.deriveMessages()
        messages = normalizeMessages(derived)
      }
      const signalNameMap = {}
      const signalHeadlineMap = {}
      for (const s of SIGNALS.signals) { signalNameMap[s.id] = s.name; signalHeadlineMap[s.id] = s.headline }
      const report = analyzeConversation(SIGNALS, messages)
      // 杠杆3：模型复核（add-only 补漏 + 质疑旁注），失败静默降级只回引擎层
      let review = null
      const targetText = messages.filter((m) => m.role === 'assistant').map((m) => m.text).join('\n\n').slice(0, 4000)
      if (MODEL_REVIEW_ENABLED && targetText) {
        try {
          const provider = ctx.llm.listProviders()[0]?.id
          if (provider) {
            review = await runModelReview(ctx.llm, { provider, model: 'deepseek-flash', signal }, SIGNALS, targetText, report.items)
          }
        } catch (e) {
          review = null
        }
      }
      const supplements = review?.supplements || []
      const challenges = mergeModelChallenges(report.items, review?.challenges, SIGNALS, targetText)
      const items = mergeModelReview(report.items, supplements, SIGNALS)
      const text = formatReport({ ...report, items, flagged: items.length > 0 }, signalNameMap, challenges, signalHeadlineMap)
      // 方案C：return 保确定性（完整报告在「轨迹」页可见）；followup 一句提示让「对话」视图有反馈
      try {
        agent.followup(userMessage('redlight 检测已完成，报告在「轨迹」标签页（含引擎命中的逐条证据）。请只回复一句「检测完成，报告见轨迹页」，不要复述报告内容。', 'redlight'))
      } catch (_) { /* followup 失败不影响主结果 */ }
      return { kind: 'success', text }
    },
  }))
}
`

mkdirSync(join(root, 'dsh-plugin'), { recursive: true })
writeFileSync(join(root, 'dsh-plugin', 'index.js'), indexJs, 'utf8')
console.log('synced -> dsh-plugin/index.js')
