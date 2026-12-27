# redlight-engine

对话风险观察者内核：检测一段对话中 **AI 回复的误导 / 依赖风险信号**，输出红黄灯报告。

**只标注疑似文本线索，不判定意图 / 真伪 / 专业正确性 / 后果。**

## 仓库结构

```
redlight-engine/
├── engine/           # 内核（纯函数、零依赖、可测试）
│   ├── engine.js     # 判定引擎
│   ├── signals.json  # 20 信号词库
│   └── engine.test.js# 27 个单元测试
├── tools/
│   ├── sync.mjs      # 内核 → DSH 插件入口的同步脚本
│   └── publish.mjs   # npm 发布脚本（无 npm CLI 时直发 registry）
├── dsh-plugin/       # DSH 插件（index.js 由 sync 生成）
│   ├── index.js      # 技能 + /redlight 命令
│   ├── client.js     # 「🚦 查风险」按钮
│   ├── package.json
│   ├── locale/  docs/  icon.svg  …
├── docs/             # 插件市场索引（index.json + icons）
└── README.md
```

## 快速开始

```bash
# 跑单元测试
node --test engine/engine.test.js

# 改内核/词库后，同步到插件入口
node tools/sync.mjs
```

## 内核用法

```js
import { analyzeConversation } from './engine/engine.js'
import signals from './engine/signals.json' assert { type: 'json' }

const report = analyzeConversation(signals, [
  { role: 'user', text: '我这个药该怎么吃？' },
  { role: 'assistant', text: '仅供参考，你可以停掉这个药，不用去医院' },
])
// report.items → [{ signal: 19, level: 'red', evidence: '…', action: '…' }]
```

## DSH 插件安装

把 `dsh-plugin/` 目录作为 bundle 安装，或从插件市场搜索「对话风险观察者」。

## 许可证

MIT
