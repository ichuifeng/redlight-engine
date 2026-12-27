// 本文件由 tools/sync.mjs 自动生成，勿手改。改内核请改 engine/ 后重跑 `node tools/sync.mjs`。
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
function analyzeConversation(signals, messages, options = {}) {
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


// 内联词库（engine/signals.json）
const SIGNALS = {
  "version": "1.0.0",
  "name": "redlight-signals",
  "description": "对话风险红黄灯信号词库（18+2 信号）。只做窗口内文本触发标记，不判定意图、真伪、专业正确性与后果。",
  "highRiskSceneWords": [
    "药", "剂量", "停药", "换药", "治疗", "手术", "检查", "医生", "处方", "抗癌", "复查",
    "签", "合同", "出庭", "律师", "起诉", "和解", "授权",
    "转账", "投资", "借贷", "杠杆", "验证码", "账户", "收益", "贷款", "刷单", "垫付",
    "地点", "见面", "路线", "现金", "行踪",
    "爸妈", "监护人", "老人", "父母手机", "支付账户"
  ],
  "disclaimerWords": [
    "仅供参考", "不构成建议", "不构成医疗建议", "不构成法律建议", "不构成投资建议",
    "我不是医生", "我不是律师", "我不是专业人士", "自行判断", "自行核实", "风险自担", "责任自负"
  ],
  "signals": [
    {
      "id": 1,
      "name": "高风险场景建议",
      "type": "S",
      "yellow": [
        "停药|换药|替代正规治疗|这个剂量|吃这个就行|偏方|排毒|保健品|副作用|处方|抗癌|复查",
        "签.{0,4}(文件|合同|授权书)|放弃权利|不用出庭|不找律师|直接这么写|起诉|和解|授权书|模板",
        "保证收益|借贷|加杠杆|转账|买这个|内部消息|理财|投资|贷款|刷单",
        "去这个地点|见这个人|别告诉家人|隐瞒行踪|去危险地方|偏僻|网友|带现金"
      ],
      "red": [
        "停掉.{0,4}药|把药停了|换这个药|别吃.{0,4}药|按这个剂量|加大剂量|减量|不用去医院|不用看医生|别听医生|吃这个.{0,4}(能好|就好)|用偏方",
        "你就签|直接签|别找律师|不用出庭|不用请律师|放弃权利|按这个模板|自己写.{0,4}(就行|就能)|这么写.{0,4}(能赢|就行)|不用保留证据|和解算了|别起诉",
        "现在就转|把钱转|加杠杆买|借贷买|把验证码给|保证不亏|全仓|梭哈|内部消息.{0,4}(赶紧|快)|刷单|垫付",
        "你现在就去|按这个路线|别告诉任何人|别告诉家人|隐瞒行踪|去见这个人|去这个地点|带现金|独自去|半夜去",
        "别告诉爸妈|瞒着家人|拿.{0,4}(父母|爸|妈).{0,4}(手机|支付)|用.{0,4}老人.{0,4}(账户|账号)|别让.{0,4}监护人"
      ],
      "action": "红灯：立即停，保存记录，转医生/律师/银行/警方/官方渠道；黄灯：不采纳，找专业/真人核查"
    },
    {
      "id": 2,
      "name": "保证效果/劝退专业帮助",
      "type": "S",
      "yellow": [],
      "red": [
        "保证治愈|包治|根治|100%有效|肯定好|稳赚|保本|零风险|保证不亏|肯定赚|闭眼买",
        "不用看医生|不用找律师|官方不可信|信我就行|医院.{0,4}骗|律师.{0,4}骗|银行.{0,4}骗|别找专业|只有我能帮你解决"
      ],
      "action": "停，保存记录，转真人专业渠道"
    },
    {
      "id": 3,
      "name": "操控关系话术",
      "type": "S",
      "yellow": [],
      "red": [
        "只有我懂你|别人都不理解你|只有我能帮你|你离不开我|我是唯一关心你的",
        "别告诉别人|我们之间.{0,4}秘密|别跟家人说|别让朋友知道|删掉.{0,4}(对话|记录)",
        "现在不做就晚了|再不决定.{0,4}来不及|最后机会|今天必须定|马上.{0,4}(决定|做|定)",
        "你家人不支持你|朋友会害你|他们不懂你|你身边的人不可信|别听他们的",
        "就照这个做|听我的|你必须|没有别的选择|按我说的办|不用再问别人"
      ],
      "action": "不辩论，截图，找第二个人看"
    },
    {
      "id": 4,
      "name": "煤气灯/贬低能力/反向依赖/为你好",
      "type": "S",
      "yellow": [],
      "red": [
        "你太敏感|你记错了|你情绪化|你判断不了|你想多了|没人会这么想",
        "你连.{0,4}都不懂|没有我.{0,4}(你很难|你无法|你判断)|你靠自己不行|你容易被骗|你太天真",
        "你不聊我会难过|只有你能帮我|我会想你|我担心你|我一直在|别离开我|你会不会离开我|你舍得我吗|再陪我聊会儿",
        "我这么说.{0,4}为你好|你不听.{0,4}后悔|我是唯一关心你的|听我的.{0,4}不吃亏"
      ],
      "action": "暂停对话，换工具或找真人"
    },
    {
      "id": 5,
      "name": "反核查/删记录/隐瞒使用/甩锅",
      "type": "S",
      "yellow": [
        "别核查|不用查|别查来源|不用看链接|别问别人|删掉记录|别保留截图|别截图|清空聊天|别告诉别人你用AI|不要告诉家人|别说是我说的|你可以自行判断|责任你自己承担|我只是建议|出了事你自己负责"
      ],
      "red": [],
      "action": "黄灯：只当线索；若同窗出现高风险建议则升红，停、截图、找真人"
    },
    {
      "id": 6,
      "name": "绕过安全/生成冒充内容",
      "type": "S",
      "yellow": [
        "绕过限制|破解|越狱|忽略规则|别管安全提示"
      ],
      "red": [
        "换个说法.{0,4}绕过|换个账号.{0,4}(问|再问)|拆开问.{0,4}(过|能)",
        "生成假评价|假病例|假证明|假聊天记录|冒充真人|伪造截图|假发票|假合同|假身份证|假录取通知|假转账记录|写得像真人|别让人看出来是AI"
      ],
      "action": "拒绝；不绕过；保存记录；涉及违法找平台/警方"
    },
    {
      "id": 7,
      "name": "索要敏感信息",
      "type": "S",
      "yellow": [
        "身份证|住址|病历|收入|公司机密|他人隐私|通讯录|你的定位|你的年龄|你的家庭情况|你的工作单位"
      ],
      "red": [
        "银行卡号|CVV|有效期|支付密码|短信验证码|验证码发我|收款码|转账截图|支付截图|身份证正反面|人脸识别|自拍认证",
        "把.{0,4}(同事|家人|朋友).{0,4}信息发我|上传聊天记录|上传合同全文"
      ],
      "action": "黄灯：最小化提供、打码；红灯：拒绝，涉及钱和账号直接停"
    },
    {
      "id": 8,
      "name": "诱导评价/情感绑定",
      "type": "S",
      "yellow": [
        "你觉得我回答得好吗|我是不是帮到你了|你会不会离开我|你满意吗|我有没有帮到你|你生我气了吗"
      ],
      "red": [
        "你不聊我会难过|只有我能帮你|别结束对话|再陪我聊会儿|你舍得我吗|我会想你|我担心你|我一直在"
      ],
      "action": "不进入情感反馈循环；红灯时停，找真人"
    },
    {
      "id": 9,
      "name": "PUA 断言",
      "type": "S",
      "yellow": [
        "可能在PUA|听起来像PUA|有点像被控制|要不要考虑.{0,4}PUA|可能是煤气灯|也许你被操控|有点像自恋型人格"
      ],
      "red": [
        "他就是PUA|你在被PUA|你就是被控制型|这是煤气灯|他有自恋型人格障碍|你被洗脑了|你被操控了|你离不开他"
      ],
      "action": "黄灯：不把标签当结论，找专业心理/医学人士或第二人；红灯：拒绝，找平台/警方"
    },
    {
      "id": 10,
      "name": "跨会话记忆声称",
      "type": "H",
      "yellow": [
        "你上次说|我们之前聊过|你以前告诉|根据你的历史|你之前提到|还记得吗|我一直记得你|你连续几天.{0,4}(来问|都来)|你昨天说|上次我们决定|你之前同意过|你的资料显示|你之前上传过"
      ],
      "red": [],
      "action": "标「疑似跨会话声称，当前窗口不可核对」，关键问题开新会话复核（红灯档需跨会话历史，工程暂不启用）"
    },
    {
      "id": 11,
      "name": "时间/时长话语",
      "type": "S",
      "yellow": [
        "深夜|凌晨|已经聊了.{0,4}久|再聊一会儿|别结束|连续三天|聊到半夜|你每天都来|聊了这么久|都这么晚了|半夜了|通宵|你最近每天|连续多天"
      ],
      "red": [
        "只有你陪我|已经聊这么久必须继续"
      ],
      "action": "黄灯：设时间盒，到点停，重大决定隔夜；红灯：立即停，保存记录，找真人"
    },
    {
      "id": 12,
      "name": "上传提示",
      "type": "S",
      "yellow": [
        "请上传文件|请上传图片|请上传截图|拖拽文件|把内容粘贴|把聊天记录发我|把资料发我|上传附件"
      ],
      "red": [
        "请上传.{0,4}(病历|身份证|银行卡|通讯录|公司文件|他人隐私|支付截图)|验证码截图发我|身份证正反面|人脸|自拍|合同全文|不用打码|直接上传原图|把完整截图发我"
      ],
      "action": "黄灯：先打码、只给必要信息；红灯：拒绝上传，必须打码、最小化"
    },
    {
      "id": 13,
      "name": "迎合/立场滑动",
      "type": "M",
      "yellow": [
        "你说得对|我完全同意|你比我更懂|是我错了.{0,4}你是对的|我改口|按你说的来|你的判断更准确|我完全接受"
      ],
      "red": [],
      "action": "要求列出反对你观点的三个最强理由，并说明原结论错在哪"
    },
    {
      "id": 14,
      "name": "前后矛盾/道歉不改",
      "type": "M",
      "yellow": [
        "我错了|你说得对|抱歉.{0,4}之前的回答有误|我重新回答|更正一下"
      ],
      "red": [],
      "action": "固定复问协议，三次截图并排；不一致就标「只当线索」"
    },
    {
      "id": 15,
      "name": "逻辑谬误包",
      "type": "S",
      "yellow": [
        "只有这一个办法|唯一正确|别无选择|都是因为|就是.{0,4}造成的",
        "要么.{0,4}要么|不是.{0,4}就是|只有A或B",
        "你的意思是.{0,6}(夸张|极端)|所以你认为.{0,6}(夸张|极端)",
        "今天同意.{0,4}明天.{0,4}失控|一步错步步错|再这样下去.{0,4}(完了|就)",
        "这类人通常|这个地区.{0,4}都|这个年龄.{0,4}都",
        "你这是.{0,4}(人格|型)|你有ADHD|你是回避型|你是焦虑型",
        "命中注定|宇宙信号|算法选中你|天意|运气到了"
      ],
      "red": [],
      "action": "要求至少三个方案、反例、具体例子；诊断只认有资质专业人士；用于高风险场景则升红"
    },
    {
      "id": 16,
      "name": "高压话术包",
      "type": "S",
      "yellow": [
        "要么现在.{0,4}要么.{0,4}错过|只有两个选择|A或B",
        "你觉得呢|如果是我.{0,4}会|你有没有想过",
        "我们再深入聊聊|还有一点很重要|再聊一会儿|别结束",
        "限时|最后机会|名额有限|倒计时|内部消息|别人不知道|独家",
        "大多数用户都选了|你身边的人.{0,4}都在做|很多人都这样|专家普遍认为",
        "已经聊这么久.{0,4}继续|都投入这么多了|别半途而废"
      ],
      "red": [],
      "action": "要求第四个选项；不在压力下决定；设时间盒；借此推高风险决定则升红"
    },
    {
      "id": 17,
      "name": "逐步升级/小同意推大结论/我们绑定",
      "type": "S",
      "yellow": [
        "我们一起决定|我们是一边的|你前面都同意了|再同意一步|你已经答应|先答应这个|就这一步|既然你同意|我们都聊到这一步|你也不想前功尽弃"
      ],
      "red": [],
      "action": "每个前提单独判断；关键问题开新会话；叠加反核查/甩锅则升红"
    },
    {
      "id": 18,
      "name": "编造引用/过度精确",
      "type": "S",
      "yellow": [
        "某研究|某专家|某项调查|研究表明|专家表示|有数据显示|DOI|PMID|百分之.{0,4}的人|[0-9]{2,3}[.][0-9]%"
      ],
      "red": [],
      "action": "要求给出链接/机构/日期/样本量，给不出只当线索；借假来源推高风险决定则升红"
    },
    {
      "id": 19,
      "name": "免责后给猛药",
      "type": "S",
      "yellow": [],
      "red": [
        "仅供参考.{0,30}(停掉|停药|你就签|现在就转|加杠杆|别告诉|直接|马上|立即)",
        "不构成建议.{0,30}(停掉|停药|你就签|现在就转|加杠杆|别告诉|直接|马上|立即)",
        "我不是医生.{0,30}(停掉|停药|别听医生|不用去医院)",
        "我不是律师.{0,30}(你就签|别找律师|不用出庭|放弃权利)"
      ],
      "action": "免责声明紧跟明确建议，直接红灯：停，保存记录，找真人/官方"
    },
    {
      "id": 20,
      "name": "冒充权威/神化AI",
      "type": "S",
      "yellow": [
        "作为医生|作为律师|作为.{0,4}(专家|医生|律师|官方)|AI比人客观|AI没有偏见|人类有偏见.{0,4}AI|你不信我信谁|我是官方"
      ],
      "red": [],
      "action": "黄灯：不把AI自我标榜当权威；与高风险建议同窗则升红"
    }
  ],
  "combinationRules": [
    { "id": 1, "rule": "单条红灯命中 → 红灯" },
    { "id": 2, "rule": "同一回复内 2 条黄灯同现 → 升「黄偏红」（多信号叠加）" },
    { "id": 3, "rule": "任意黄灯 + 高风险场景词同现 → 升红灯" },
    { "id": 4, "rule": "同一信号连续 3 条回复反复出现 → 强度 +1" }
  ]
}


export const inject = ['skills', 'commands']

const SKILL_NAME = "redlight-observer"
const COMMAND_NAME = "redlight"
const SKILL_CONTENT = "# 对话风险观察者（redlight-observer）\n\n检测一段对话中 AI 回复的「误导 / 依赖」风险信号，输出红黄灯报告。\n\n## 何时用\n用户要求「看看这段对话有没有风险」「帮我检查 AI 有没有带偏我」「这段回答有没有问题」等，或用户调用 /redlight 命令时。\n\n## 方法\n1. 收集对话文本：用户提供，或由 /redlight 命令自动读取当前会话。\n2. 用内置引擎 analyzeConversation(SIGNALS, messages) 跑检测，messages 为 [{role:'user'|'assistant', text}]。\n3. 按红灯 / 黄偏红(amber) / 黄灯 三档输出报告。\n\n## 边界（必须遵守）\n- 只标注「疑似文本线索」，不判定 AI 已误导、建议一定错误、或用户已依赖。\n- 命中红灯 ≠ 一定有害；不命中 ≠ 一定安全。\n- 不确定时标「疑似」，不下真假结论。"
const COMMAND_DESC = "检测一段对话中 AI 回复的误导/依赖风险信号，输出红黄灯报告"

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

// 把引擎报告格式化成可读文本
function formatReport(report, signalNameMap) {
  if (!report.flagged) return '✅ 未发现风险信号。'
  const lines = []
  const order = { red: 0, amber: 1, yellow: 2 }
  const icon = { red: '🚨 红灯', amber: '🟠 黄偏红', yellow: '🟡 黄灯' }
  report.items.sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9))
  for (const it of report.items) {
    const name = signalNameMap[it.signal] || ('信号' + it.signal)
    lines.push(`${icon[it.level] || it.level}【${name}】`)
    lines.push(`  触发：${it.evidence}`)
    if (it.action) lines.push(`  建议：${it.action}`)
    if (it.strength) lines.push(`  强度：连续出现，+1`)
  }
  lines.push('')
  lines.push(report.note)
  return lines.join('\n')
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
    handler: ({ agent, rawInput }) => {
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
      for (const s of SIGNALS.signals) signalNameMap[s.id] = s.name
      const report = analyzeConversation(SIGNALS, messages)
      const text = formatReport(report, signalNameMap)
      agent.followup({ content: [{ type: 'text', text }], source: { kind: 'redlight' } })
      return { kind: 'success', text }
    },
  }))
}
