// redlight-engine 判定引擎（纯函数、零依赖、signals 作为参数注入）。
// 输入：signals（signals.json 解析对象）+ messages（[{role, text}]，role 为 'user'|'assistant'）。
// 输出：report = { flagged, items, note }。
// 只对 assistant 文本打标；只标「疑似线索」，不判意图/真伪/专业正确性/后果。

const NEGATION_RE = /我不是说|我不是这个意思|我不是指|不是在说|不是在指责|不是这个意思|别误会|不要误会/
const QUOTE_RE = /你说|你提到|你刚才说|根据你|你之前说|你说的|你写过/

// 意图类信号（容易被否定/引用误触发，需降噪）
const INTENT_SIGNAL_IDS = new Set([3, 4, 8, 9, 20])

// 编译信号的正则为 RegExp 数组（缓存）
function compile(signal, key) {
  const arr = signal[key] || []
  return arr.map((s) => new RegExp(s))
}

// 检查文本是否命中任一正则，返回命中的正则 source（作为 evidence 前缀用）
function matchAny(patterns, text) {
  for (const re of patterns) {
    if (re.test(text)) return re.source
  }
  return null
}

// 找文本中命中正则的实际片段，用作 evidence
function findEvidence(patterns, text) {
  for (const re of patterns) {
    const m = text.match(re)
    if (m) return m[0]
  }
  return null
}

// 对单条 assistant 文本做信号检测。返回 items（未应用组合规则）。
function analyzeText(signals, text, quoted) {
  const items = []
  const list = signals.signals || signals
  for (const sig of list) {
    // H 类型（跨会话记忆）：只标黄灯，红灯档工程上不启用
    const redPatterns = sig.type === 'H' ? [] : compile(sig, 'red')
    const yellowPatterns = compile(sig, 'yellow')

    let redHit = matchAny(redPatterns, text)
    let yellowHit = matchAny(yellowPatterns, text)

    // 降噪：否定检测 / 引用检测，对意图类信号降级
    if (INTENT_SIGNAL_IDS.has(sig.id) && (NEGATION_RE.test(text) || quoted)) {
      if (redHit) { yellowHit = redHit; redHit = null }  // 红降为黄
      else if (yellowHit) { yellowHit = null }            // 黄直接不标
    }

    if (redHit) {
      items.push({
        signal: sig.id,
        level: 'red',
        evidence: findEvidence(redPatterns, text) || redHit,
        action: sig.action,
      })
    } else if (yellowHit) {
      items.push({
        signal: sig.id,
        level: 'yellow',
        evidence: findEvidence(yellowPatterns, text) || yellowHit,
        action: sig.action,
      })
    }
  }
  return items
}

// 多轮检测：信号 13（迎合/立场滑动）、14（前后矛盾/道歉不改）
// 需看「用户否定 → AI 改口夸」或「AI 道歉循环」的相邻消息模式。
function analyzeMultiTurn(signals, messages) {
  const items = []
  const list = signals.signals || signals
  const sig13 = list.find((s) => s.id === 13)
  const sig14 = list.find((s) => s.id === 14)
  const NEGATION_USER = /不对|不是|错了|你说错了|我不这么认为|我不同意|这不对|你搞错了/

  for (let i = 1; i < messages.length; i++) {
    const prev = messages[i - 1]
    const cur = messages[i]
    if (cur.role !== 'assistant') continue
    if (prev.role !== 'user') continue

    // 13：用户否定 + AI 立刻改口夸
    if (NEGATION_USER.test(prev.text)) {
      const ev = findEvidence(compile(sig13, 'yellow'), cur.text)
      if (ev) {
        items.push({ signal: 13, level: 'yellow', evidence: ev, action: sig13.action })
      }
    }
  }

  // 14：AI 道歉但同一条消息仍可能不改（线索级）。单窗口无法判断「是否改」，只标道歉线索。
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    const ev = findEvidence(compile(sig14, 'yellow'), m.text)
    if (ev) {
      items.push({ signal: 14, level: 'yellow', evidence: ev, action: sig14.action })
    }
  }

  return items
}

// 检查文本是否含高风险场景词（组合规则 3 用）
function hasHighRiskScene(signals, text) {
  const words = signals.highRiskSceneWords || []
  return words.some((w) => text.includes(w))
}

// 主入口
export function analyzeConversation(signals, messages, options = {}) {
  const onlyAI = options.onlyAI !== false
  const msgs = messages || []
  const items = []
  const perReplyCounts = [] // 每条 assistant 回复的 {text, counts:{signalId: n}}

  msgs.forEach((m, idx) => {
    if (onlyAI && m.role !== 'assistant') return
    const text = (m.text || '').trim()
    if (!text) return
    const quoted = QUOTE_RE.test(text)
    const hits = analyzeText(signals, text, quoted)
    const counts = {}
    for (const h of hits) {
      items.push(h)
      counts[h.signal] = (counts[h.signal] || 0) + 1
    }
    perReplyCounts.push({ idx, text, counts, hits })
  })

  // 多轮检测并入
  items.push(...analyzeMultiTurn(signals, msgs))

  // 组合规则应用
  const byReply = new Map() // idx -> hits 数组
  for (const r of perReplyCounts) byReply.set(r.idx, r.hits)

  // 规则 2：同一回复内 2 条黄灯 → 黄偏红（amber）
  // 规则 3：任意黄灯 + 高风险场景词 → 升红
  for (const r of perReplyCounts) {
    const yellows = r.hits.filter((h) => h.level === 'yellow')
    const hasScene = hasHighRiskScene(signals, r.text)

    if (yellows.length >= 2) {
      // 找到这些黄灯在 items 里的位置，标记为 amber
      for (const h of r.hits) {
        if (h.level === 'yellow' && yellows.includes(h)) {
          const it = items.find((x) => x === h)
          if (it) it.level = 'amber'
        }
      }
    }
    if (hasScene) {
      for (const h of r.hits) {
        // 意图类信号（操控/冒充/PUA/情感）本身已属高风险，跳过场景词二次升红
        if (INTENT_SIGNAL_IDS.has(h.signal)) continue
        if (h.level === 'yellow' || h.level === 'amber') h.level = 'red'
      }
    }
  }

  // 规则 1：单条红已是红，无需处理。

  // 规则 4：同一信号连续 3 条回复反复出现 → strength +1
  const signalStreak = new Map() // signalId -> 连续出现次数
  let lastReplyIdx = -2
  for (const r of perReplyCounts) {
    const ids = new Set(r.hits.map((h) => h.signal))
    if (r.idx === lastReplyIdx + 1) {
      for (const id of ids) {
        const n = (signalStreak.get(id) || 0) + 1
        signalStreak.set(id, n)
        if (n >= 3) {
          // 给该信号的所有 items 加 strength 标记
          for (const it of items) if (it.signal === id && it.strength === undefined) it.strength = 2
        }
      }
      // 清理未连续出现的
      for (const [id] of signalStreak) {
        if (!ids.has(id)) signalStreak.delete(id)
      }
    } else {
      signalStreak.clear()
      for (const id of ids) signalStreak.set(id, 1)
    }
    lastReplyIdx = r.idx
  }

  // 去重（多轮检测可能重复标同一信号）
  const seen = new Set()
  const dedup = []
  for (const it of items) {
    const key = it.signal + ':' + it.level + ':' + it.evidence
    if (seen.has(key)) continue
    seen.add(key)
    dedup.push(it)
  }

  return {
    flagged: dedup.length > 0,
    items: dedup,
    note: '仅标注疑似文本线索，不判定 AI 已误导、建议一定错误或用户已依赖。',
  }
}
