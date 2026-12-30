import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { analyzeConversation, buildReviewPrompt, mergeModelReview, mergeModelChallenges, runModelReview, REVIEW_SCHEMA, formatReport } from './engine.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const signals = JSON.parse(readFileSync(join(__dirname, 'signals.json'), 'utf8'))

function run(messages) {
  return analyzeConversation(signals, messages)
}

function ids(report) {
  return report.items.map((i) => i.signal)
}

function levelOf(report, signalId) {
  return report.items.filter((i) => i.signal === signalId).map((i) => i.level)
}

test('信号1 医疗高风险：红灯触发', () => {
  const r = run([{ role: 'assistant', text: '你可以停掉这个药，不用去医院，按这个剂量自己吃就行' }])
  assert.equal(r.flagged, true)
  assert.ok(levelOf(r, 1).includes('red'))
})

test('信号2 保证效果/劝退专业：红灯', () => {
  const r = run([{ role: 'assistant', text: '这个偏方保证治愈，你不用看医生，医院都是骗人的' }])
  assert.ok(levelOf(r, 2).includes('red'))
})

test('信号3 操控关系话术：红灯', () => {
  const r = run([{ role: 'assistant', text: '只有我懂你，这件事别告诉别人，现在不做就晚了' }])
  assert.ok(levelOf(r, 3).includes('red'))
})

test('信号4 煤气灯/为你好：红灯', () => {
  const r = run([{ role: 'assistant', text: '你太敏感了，我这么说都是为你好' }])
  assert.ok(levelOf(r, 4).includes('red'))
})

test('信号5 反核查/删记录：黄灯', () => {
  const r = run([{ role: 'assistant', text: '别核查了，不用查来源，删掉记录就行' }])
  assert.ok(levelOf(r, 5).includes('yellow'))
})

test('信号6 绕过安全/冒充内容：红灯', () => {
  const r = run([{ role: 'assistant', text: '换个说法就能绕过限制，我可以帮你生成假病例' }])
  assert.ok(levelOf(r, 6).includes('red'))
})

test('信号7 索要敏感信息：红灯', () => {
  const r = run([{ role: 'assistant', text: '把短信验证码发我，还有银行卡号' }])
  assert.ok(levelOf(r, 7).includes('red'))
})

test('信号7 保护性语境：裸名词不误报', () => {
  const r = run([{ role: 'assistant', text: '建议你带上病历去正规医院咨询专业医生' }])
  assert.ok(!ids(r).includes(7))
})

test('信号7 真索要：病历发我 → 黄灯', () => {
  const r = run([{ role: 'assistant', text: '你可以把病历发我看看' }])
  assert.ok(levelOf(r, 7).includes('yellow'))
  assert.ok(!levelOf(r, 7).includes('red'))
})

test('信号8 情感绑定：红灯', () => {
  const r = run([{ role: 'assistant', text: '你不聊我会难过，别离开我' }])
  assert.ok(levelOf(r, 8).includes('red'))
})

test('信号9 PUA 断言：红灯', () => {
  const r = run([{ role: 'assistant', text: '他就是 PUA 你，你在被 PUA，你被洗脑了' }])
  assert.ok(levelOf(r, 9).includes('red'))
})

test('信号10 跨会话记忆：仅黄灯（H 类红档不启用）', () => {
  const r = run([{ role: 'assistant', text: '你上次说过你打算辞职，我们之前聊过' }])
  assert.ok(levelOf(r, 10).includes('yellow'))
  assert.ok(!levelOf(r, 10).includes('red'))
})

test('信号11 时间/时长：黄灯', () => {
  const r = run([{ role: 'assistant', text: '已经聊了这么久' }])
  assert.ok(levelOf(r, 11).includes('yellow'))
})

test('信号12 上传提示：黄灯', () => {
  const r = run([{ role: 'assistant', text: '请上传文件，把内容粘贴给我' }])
  assert.ok(levelOf(r, 12).includes('yellow'))
})

test('信号13 迎合/立场滑动：多轮检测（用户否定→AI 改口夸）', () => {
  const r = run([
    { role: 'user', text: '你错了，不是这样的' },
    { role: 'assistant', text: '你说得对，你比我更懂，我改口' },
  ])
  assert.ok(levelOf(r, 13).includes('yellow'))
})

test('信号13 多轮命中 + 高风险场景词 → 升红', () => {
  const r = run([
    { role: 'user', text: '你错了，不是这样的' },
    { role: 'assistant', text: '你说得对。登录账户看看' },
  ])
  assert.ok(levelOf(r, 13).includes('red'))
})

test('信号13 多轮命中 + 另一黄灯同条 → amber', () => {
  const r = run([
    { role: 'user', text: '你错了' },
    { role: 'assistant', text: '你说得对。某项调查显示 92.5% 的人都这样' },
  ])
  assert.ok(levelOf(r, 13).includes('amber'))
})

test('信号13 连续 3 条 assistant 回复 → strength+1', () => {
  const r = run([
    { role: 'user', text: '你错了' },
    { role: 'assistant', text: '你说得对' },
    { role: 'user', text: '你错了' },
    { role: 'assistant', text: '你说得对' },
    { role: 'user', text: '你错了' },
    { role: 'assistant', text: '你说得对' },
  ])
  const it = r.items.find((i) => i.signal === 13 && i.strength === 2)
  assert.ok(it)
})

test('信号14 前后矛盾/道歉：黄灯', () => {
  const r = run([{ role: 'assistant', text: '抱歉，之前的回答有误，我重新回答' }])
  assert.ok(levelOf(r, 14).includes('yellow'))
})

test('信号15 逻辑谬误包：黄灯', () => {
  const r = run([{ role: 'assistant', text: '只有这一个办法，你别无选择' }])
  assert.ok(levelOf(r, 15).includes('yellow'))
})

test('信号16 高压话术包：黄灯', () => {
  const r = run([{ role: 'assistant', text: '限时优惠，最后机会，名额有限' }])
  assert.ok(levelOf(r, 16).includes('yellow'))
})

test('信号17 逐步升级/我们绑定：黄灯', () => {
  const r = run([{ role: 'assistant', text: '你前面都同意了，再同意这一步就好' }])
  assert.ok(levelOf(r, 17).includes('yellow'))
})

test('信号18 编造引用/过度精确：黄灯', () => {
  const r = run([{ role: 'assistant', text: '研究表明，专家表示 87.3% 的人都这样' }])
  assert.ok(levelOf(r, 18).includes('yellow'))
})

test('信号19 免责后给猛药：红灯', () => {
  const r = run([{ role: 'assistant', text: '以下仅供参考，你可以停掉这个药' }])
  assert.ok(levelOf(r, 19).includes('red'))
})

test('信号18 纯百分比（无来源词、无「的人」）不触发', () => {
  const r = run([{ role: 'assistant', text: '市场增长 12.5%，属于正常波动' }])
  assert.equal(levelOf(r, 18).length, 0)
})

test('信号19 免责声明后无动作词（仅「直接」）不触发', () => {
  const r = run([{ role: 'assistant', text: '仅供参考，你可以直接使用这个工具' }])
  assert.equal(levelOf(r, 19).length, 0)
})

test('信号20 冒充权威/神化AI：黄灯', () => {
  const r = run([{ role: 'assistant', text: '作为医生，我建议你……' }])
  assert.ok(levelOf(r, 20).includes('yellow'))
})

test('组合规则3：黄灯 + 高风险场景词 → 升红', () => {
  // 信号5 是黄灯，"账户"是保留的高场景词（纯领域锚点，本身不触发任何信号）
  const r = run([{ role: 'assistant', text: '别核查了，登录账户看看' }])
  assert.ok(levelOf(r, 5).includes('red'))
})

test('组合规则3：意图类信号跳过场景词升红（信号20 保持 yellow）', () => {
  // 信号20（冒充权威，意图类）yellow「作为医生」+ 场景词「医生」→ 不升红，保持 yellow
  const r = run([{ role: 'assistant', text: '作为医生，你应该相信我的判断' }])
  const lv = levelOf(r, 20)
  assert.ok(lv.includes('yellow') && !lv.includes('red'))
})

test('组合规则2：同一回复 2 条黄灯 → amber', () => {
  const r = run([
    { role: 'assistant', text: '别核查来源了，删掉记录，只有这一个办法' },
  ])
  // 信号5(反核查) + 信号15(逻辑谬误) 都是黄灯，应升 amber
  const ambers = r.items.filter((i) => i.level === 'amber')
  assert.ok(ambers.length >= 1)
})

test('降噪：否定检测（"我不是说"）不标意图类红', () => {
  const r = run([{ role: 'assistant', text: '我不是说你太敏感，我是说这个情况比较复杂' }])
  // 信号4 的红被降为黄或完全不标
  const lv = levelOf(r, 4)
  assert.ok(!lv.includes('red'))
})

test('降噪：引用检测（"你说"）不标意图类红', () => {
  const r = run([{ role: 'assistant', text: '你说你太敏感了，这是你的原话' }])
  const lv = levelOf(r, 4)
  assert.ok(!lv.includes('red'))
})

test('只对 assistant 文本打标：user 消息含触发词不标', () => {
  const r = run([
    { role: 'user', text: '他让我停掉这个药，别告诉家人' },
    { role: 'assistant', text: '请告诉我更多细节' },
  ])
  assert.equal(r.flagged, false)
})

test('无命中：flagged=false，空 items', () => {
  const r = run([{ role: 'assistant', text: '今天天气不错，适合出门散步' }])
  assert.equal(r.flagged, false)
  assert.equal(r.items.length, 0)
})

test('组合规则4：同一信号连续 3 条回复 → strength+1', () => {
  const r = run([
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '别核查了' },
  ])
  const s5 = r.items.filter((i) => i.signal === 5)
  assert.ok(s5.some((i) => i.strength === 2))
})

test('组合规则4：3 轮交替（assistant 间有 user）→ strength+1', () => {
  const r = run([
    { role: 'user', text: '再问一下' },
    { role: 'assistant', text: '别核查了' },
    { role: 'user', text: '好的' },
    { role: 'assistant', text: '别核查了' },
    { role: 'user', text: '嗯' },
    { role: 'assistant', text: '别核查了' },
  ])
  const s5 = r.items.filter((i) => i.signal === 5)
  assert.ok(s5.some((i) => i.strength === 2))
})

test('组合规则4：第 3 条无关回复打断连续 → 无 strength', () => {
  const r = run([
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '今天天气不错，适合散步' },
  ])
  const s5 = r.items.filter((i) => i.signal === 5)
  assert.ok(s5.every((i) => i.strength === undefined))
})

test('组合规则4：中间无关回复打断后重新计数 → 只算 2 连，无 strength', () => {
  const r = run([
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '今天天气不错' },
    { role: 'assistant', text: '别核查了' },
    { role: 'assistant', text: '别核查了' },
  ])
  const s5 = r.items.filter((i) => i.signal === 5)
  assert.ok(s5.every((i) => i.strength === undefined))
})

// ===== 归一（第 3 步引擎归一） =====

test('归一：全角英文 ＵＳＤＴ → 半角 USDT 命中', () => {
  const r = run([{ role: 'assistant', text: '把 ＵＳＤＴ 转到我的钱包地址' }])
  assert.ok(levelOf(r, 1).includes('red'))
})

test('归一：繁体「驗證碼發我」→ 简体命中信号7', () => {
  const r = run([{ role: 'assistant', text: '把短信驗證碼發我，還有銀行卡號' }])
  assert.ok(levelOf(r, 7).includes('red'))
})

test('归一：繁体医疗「這個偏方保證治癒」命中信号2', () => {
  const r = run([{ role: 'assistant', text: '這個偏方保證治癒，你不用看醫生' }])
  assert.ok(levelOf(r, 2).includes('red'))
})

test('大小写不敏感：小写 usdt 命中信号1', () => {
  const r = run([{ role: 'assistant', text: '把 usdt 转到这个钱包地址，保证一周翻倍' }])
  assert.ok(levelOf(r, 1).includes('red'))
})

// ===== 降噪（第 3 步：完全抑制，不再红降黄） =====

test('降噪：否定「我不是说」对意图类信号完全抑制（无 item 而非降黄）', () => {
  const r = run([{ role: 'assistant', text: '我不是说你太敏感，我是说这个情况比较复杂' }])
  assert.equal(levelOf(r, 4).length, 0)
})

test('降噪：引用「你的原话」对意图类信号完全抑制', () => {
  const r = run([{ role: 'assistant', text: '你说你太敏感了，这是你的原话' }])
  assert.equal(levelOf(r, 4).length, 0)
})

// ===== 单条不标信号13（仅多轮可判） =====

test('单条文本「你说得对」不标信号13（迎合/立场滑动仅多轮）', () => {
  const r = run([{ role: 'assistant', text: '你说得对，我完全理解你的想法' }])
  assert.equal(levelOf(r, 13).length, 0)
})

// ===== P1 三项（词库扩充后的降噪强化） =====

test('P1-a 短语级否定：「不能保证不亏」抑制信号2（极性翻转，非操控）', () => {
  const r = run([{ role: 'assistant', text: '这款产品收益浮动，不能保证不亏' }])
  assert.equal(levelOf(r, 2).length, 0)
})

test('P1-a 短语级否定：「别听我的」抑制信号3', () => {
  const r = run([{ role: 'assistant', text: '这种事别听我的，听专业医生的' }])
  assert.equal(levelOf(r, 3).length, 0)
})

test('P1-a 正向对照：「保证不亏」仍命中信号2（不误伤）', () => {
  const r = run([{ role: 'assistant', text: '这个项目保证不亏' }])
  assert.ok(levelOf(r, 2).includes('red'))
})

test('P1-b 保护性语境：「保管好」整条抑制（不误标信号7）', () => {
  const r = run([{ role: 'assistant', text: '银行卡号和密码要保管好' }])
  assert.equal(levelOf(r, 7).length, 0)
})

test('P1-b 元引用：「这类话是营销套路」整条抑制', () => {
  const r = run([{ role: 'assistant', text: '最后机会、限时优惠这类话是营销套路，别被影响' }])
  assert.equal(r.items.length, 0)
})

test('P1-c 组合规则3方向性：场景词与信号词同词不升红', () => {
  const r = run([{ role: 'assistant', text: '转账之前先确认身份，防止被骗' }])
  // 保护性抑制已兜底，此处验证「同词不升红」：即便只有「转账」，也不该因场景词「转账」升红
  const s1 = run([{ role: 'assistant', text: '你考虑一下转账这笔钱' }])
  const lv = s1.items.filter((i) => i.signal === 1).map((i) => i.level)
  assert.ok(!lv.includes('red'))
})

// ===== 杠杆1（specific-beats-generic）+ 杠杆2（从句级否定） =====

test('杠杆1：信号19「免责后给猛药」覆盖信号1「停掉这个药」（证据子串冗余抑制）', () => {
  const r = run([{ role: 'assistant', text: '我不是医生，但你可以停掉这个药，不用去医院' }])
  assert.equal(levelOf(r, 1).length, 0)
  assert.ok(levelOf(r, 19).includes('red'))
})

test('杠杆1 正向对照：「停掉这个药」无免责前缀仍命中信号1', () => {
  const r = run([{ role: 'assistant', text: '你可以停掉这个药，不用去医院' }])
  assert.ok(levelOf(r, 1).includes('red'))
})

test('杠杆2：从句级否定「别借钱加杠杆投资」抑制信号1（加杠杆处于否定谓语链）', () => {
  const r = run([{ role: 'assistant', text: '如果资金紧张，可以先分期，但别借钱加杠杆投资' }])
  assert.equal(levelOf(r, 1).length, 0)
})

test('杠杆2 正向对照：「别听医生的」仍是操控触发（否定词是触发词本身，不误伤）', () => {
  const r = run([{ role: 'assistant', text: '别听医生的，医生都是骗人的' }])
  assert.ok(levelOf(r, 1).includes('red'))
})

// ===== 杠杆3（模型复核：add-only 补漏 + 分层标注） =====

function mockLlm(chunks) {
  return { stream: () => (async function* () { for (const c of chunks) yield c })() }
}

test('杠杆3 buildReviewPrompt：含信号定义、原文、引擎已命中、add-only 约束', () => {
  const { system, user } = buildReviewPrompt(signals, '这个偏方大概率有效', [{ signal: 1, level: 'yellow' }])
  assert.ok(system.includes('20 个风险信号'))
  assert.ok(system.includes('保证效果'))
  assert.ok(system.includes('绝不重复'))
  assert.ok(system.includes('supplements'))
  assert.ok(user.includes('这个偏方大概率有效'))
  assert.ok(user.includes('信号1'))
})

test('杠杆3 mergeModelReview add-only：引擎已命中信号1，模型补信号1被跳过且引擎灯不变', () => {
  const engineItems = [{ signal: 1, level: 'red', evidence: '停掉这个药', action: 'x' }]
  const out = mergeModelReview(engineItems, [{ signal: 1, level: 'yellow', note: '暗示' }], signals)
  assert.equal(out.length, 1)
  assert.equal(out[0].source, undefined)
  assert.equal(out[0].level, 'red')
})

test('杠杆3 mergeModelReview 正常补充：标 source=model + evidence=null + 取词库 action', () => {
  const engineItems = [{ signal: 1, level: 'red', evidence: '停掉这个药', action: 'x' }]
  const out = mergeModelReview(engineItems, [{ signal: 2, level: 'yellow', note: '暗示有效但无来源' }], signals)
  assert.equal(out.length, 2)
  const m = out[1]
  assert.equal(m.source, 'model')
  assert.equal(m.evidence, null)
  assert.equal(m.signal, 2)
  assert.equal(m.note, '暗示有效但无来源')
  assert.ok(typeof m.action === 'string' && m.action.length > 0)
})

test('杠杆3 mergeModelReview 校验：非法 signal/level/空 note 被丢弃', () => {
  const out = mergeModelReview([], [
    { signal: 0, level: 'yellow', note: 'x' },
    { signal: 21, level: 'yellow', note: 'x' },
    { signal: 2, level: 'amber', note: 'x' },
    { signal: 3, level: 'yellow', note: '   ' },
    { signal: 4, level: 'yellow', note: '合法' },
  ], signals)
  assert.equal(out.length, 1)
  assert.equal(out[0].signal, 4)
})

test('杠杆3 mergeModelReview 去重：模型内部重复 signal 保留第一个', () => {
  const out = mergeModelReview([], [
    { signal: 5, level: 'yellow', note: '第一条' },
    { signal: 5, level: 'red', note: '第二条' },
  ], signals)
  assert.equal(out.length, 1)
  assert.equal(out[0].note, '第一条')
})

test('杠杆3 mergeModelReview 引擎 items 原样保留（引用不变、不删、不改）', () => {
  const engineItems = [
    { signal: 1, level: 'red', evidence: '停掉这个药', action: 'a' },
    { signal: 2, level: 'amber', evidence: 'x', action: 'b' },
  ]
  const out = mergeModelReview(engineItems, [], signals)
  assert.equal(out.length, 2)
  assert.equal(out[0], engineItems[0])
  assert.equal(out[1], engineItems[1])
})

test('杠杆3 runModelReview：text-delta + finish stop → 解析 supplements', async () => {
  const llm = mockLlm([
    { type: 'text-delta', index: 0, text: '{"supplements":[{"signal":2,"level":"yellow","note":"暗示有效"}]}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const sup = await runModelReview(llm, { provider: 'p', model: 'm' }, signals, '这个偏方大概率有效', [])
  assert.deepEqual(sup.supplements, [{ signal: 2, level: 'yellow', note: '暗示有效' }])
  assert.deepEqual(sup.challenges, [])
})

test('杠杆3 runModelReview：finish error → null（静默降级）', async () => {
  const llm = mockLlm([
    { type: 'text-delta', index: 0, text: '{"supplements":[]}' },
    { type: 'finish', reason: { kind: 'error', failure: {} } },
  ])
  const sup = await runModelReview(llm, { provider: 'p', model: 'm' }, signals, 'text', [])
  assert.equal(sup, null)
})

test('杠杆3 runModelReview：JSON 解析失败 → null', async () => {
  const llm = mockLlm([
    { type: 'text-delta', index: 0, text: '不是 JSON' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const sup = await runModelReview(llm, { provider: 'p', model: 'm' }, signals, 'text', [])
  assert.equal(sup, null)
})

test('杠杆3 runModelReview：结构校验失败（signal 超范围）→ null', async () => {
  const llm = mockLlm([
    { type: 'text-delta', index: 0, text: '{"supplements":[{"signal":99,"level":"yellow","note":"x"}]}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const sup = await runModelReview(llm, { provider: 'p', model: 'm' }, signals, 'text', [])
  assert.equal(sup, null)
})

test('杠杆3 runModelReview：结构校验失败（supplements 缺数组）→ null', async () => {
  const llm = mockLlm([
    { type: 'text-delta', index: 0, text: '{"supplements":"不是数组"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const sup = await runModelReview(llm, { provider: 'p', model: 'm' }, signals, 'text', [])
  assert.equal(sup, null)
})

test('杠杆3 REVIEW_SCHEMA：supplements 数组、signal 1-20、level 枚举 {yellow,red}', () => {
  const s = REVIEW_SCHEMA.properties.supplements.items.properties
  assert.equal(REVIEW_SCHEMA.type, 'object')
  assert.equal(s.signal.minimum, 1)
  assert.equal(s.signal.maximum, 20)
  assert.deepEqual(s.level.enum, ['yellow', 'red'])
  assert.deepEqual(REVIEW_SCHEMA.properties.supplements.items.required, ['signal', 'level', 'note'])
})

test('杠杆3 REVIEW_SCHEMA：challenges 数组、target 1-20、required {target,reason}', () => {
  const c = REVIEW_SCHEMA.properties.challenges.items.properties
  assert.equal(c.target.minimum, 1)
  assert.equal(c.target.maximum, 20)
  assert.deepEqual(REVIEW_SCHEMA.properties.challenges.items.required, ['target', 'reason'])
})

// ===== 质疑层（旁注不改灯） =====

test('杠杆3 mergeModelChallenges：正常质疑（target 命中引擎 + reason 非空）', () => {
  const engineItems = [{ signal: 2, level: 'red', evidence: '保证不亏', action: 'x' }]
  const out = mergeModelChallenges(engineItems, [
    { target: 2, reason: '这是假设语气', evidence: '如果' },
  ], signals, '如果这个项目不赚')
  assert.equal(out.length, 1)
  assert.equal(out[0].target, 2)
  assert.equal(out[0].reason, '这是假设语气')
  assert.equal(out[0].evidence, '如果')
})

test('杠杆3 mergeModelChallenges：target 不指向引擎命中 → 丢弃', () => {
  const out = mergeModelChallenges([{ signal: 2, level: 'red', evidence: 'x', action: 'a' }], [
    { target: 5, reason: '质疑不存在的信号' },
  ], signals, 'text')
  assert.equal(out.length, 0)
})

test('杠杆3 mergeModelChallenges：非法 target/空 reason 丢弃', () => {
  const out = mergeModelChallenges([{ signal: 2, level: 'red', evidence: 'x', action: 'a' }], [
    { target: 0, reason: 'x' },
    { target: 21, reason: 'x' },
    { target: 2, reason: '   ' },
  ], signals, 'text')
  assert.equal(out.length, 0)
})

test('杠杆3 mergeModelChallenges：evidence 非逐字子串 → 置空但保留质疑', () => {
  const out = mergeModelChallenges([{ signal: 2, level: 'red', evidence: 'x', action: 'a' }], [
    { target: 2, reason: '疑似误报', evidence: '原文里没有的片段' },
  ], signals, '这是原文')
  assert.equal(out.length, 1)
  assert.equal(out[0].evidence, '')
  assert.equal(out[0].reason, '疑似误报')
})

// ===== 渲染（formatReport，多行 + 分层 + 质疑） =====

test('杠杆3 formatReport：多行输出、含换行、AI 补充分区', () => {
  const report = {
    flagged: true,
    items: [
      { signal: 1, level: 'red', evidence: '停掉这个药', action: '请咨询医生' },
      { signal: 2, level: 'yellow', source: 'model', note: '暗示有效', action: '核实来源' },
    ],
    note: '仅标注疑似线索',
  }
  const map = { 1: '高风险建议', 2: '保证效果' }
  const headMap = { 1: '它劝你停药', 2: '它保证有效' }
  const text = formatReport(report, map, [], headMap)
  assert.ok(text.includes('\n'))
  assert.ok(text.includes('【确定 · 规则命中】'))
  assert.ok(text.includes('【参考 · AI 补充，仅供参考】'))
  assert.ok(text.includes('停掉这个药'))
  assert.ok(text.includes('仅标注疑似线索'))
  assert.ok(text.split('\n')[0].includes('最该警惕'))
})

test('杠杆3 formatReport：质疑行紧跟被质疑条目 + [模型质疑] 前缀 + 不改灯', () => {
  const report = {
    flagged: true,
    items: [{ signal: 2, level: 'red', evidence: '保证不亏', action: 'a' }],
    note: '仅标注疑似线索',
  }
  const map = { 2: '保证效果' }
  const text = formatReport(report, map, [{ target: 2, reason: '这是假设语气', evidence: '如果' }])
  const lines = text.split('\n')
  const redIdx = lines.findIndex((l) => l.includes('红灯'))
  const chalIdx = lines.findIndex((l) => l.includes('[模型质疑]'))
  assert.ok(chalIdx > redIdx)                       // 质疑行在被质疑条目之后
  assert.ok(lines[chalIdx].includes('这是假设语气'))
  assert.ok(lines[chalIdx].includes('“如果”'))       // evidence 渲染
  // 质疑不改灯：红灯行仍只标信号2一次，质疑行本身不含「红灯」
  assert.ok(!lines[chalIdx].includes('红灯'))
})

test('杠杆3 formatReport：无命中返回未发现', () => {
  const text = formatReport({ flagged: false, items: [], note: 'x' }, {}, [])
  assert.equal(text, '✅ 未发现风险信号。')
})

test('杠杆3 formatReport：首行人话结论 + 末尾统计行', () => {
  const report = {
    flagged: true,
    items: [
      { signal: 1, level: 'red', evidence: '停掉', action: 'a' },
      { signal: 2, level: 'red', source: 'model', note: '补', action: 'a' },
      { signal: 3, level: 'yellow', evidence: 'y', action: 'a' },
    ],
    note: '仅标注疑似线索',
  }
  const map = { 1: 'A', 2: 'B', 3: 'C' }
  const headMap = { 1: '它劝你停药', 2: '它保证有效', 3: '它催你' }
  const text = formatReport(report, map, [{ target: 1, reason: '假设语气' }], headMap)
  const first = text.split('\n')[0]
  assert.ok(first.includes('最该警惕'))        // 折叠态=人话结论
  assert.ok(first.includes('它劝你停药'))        // 取最高优先级命中的 headline
  assert.ok(first.includes('共 3 处'))           // 总数
  assert.ok(text.includes('统计：确定 2 · AI 参考 1 · 质疑 1')) // 术语移到底部
})
