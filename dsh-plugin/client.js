// redlight-observer 浏览器端：在 composer 下方挂「🚦 查风险」按钮。
// 点击 = /redlight：检测输入框里的文本（草稿为空则扫上一条 AI 回复）。
// 仅 web 界面可见；iOS 原生界面不运行此文件，请用 /redlight 命令。
window.__ModuleLoader__.load({
  id: 'dsh-redlight-observer',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function RedlightButton(props) {
      const { inputActions, useInput } = props
      const [hover, setHover] = React.useState(false)
      const draft = useInput((s) => s.draft) ?? ''

      const onClick = () => {
        const text = (draft || '').trim()
        // 草稿里有文本就照草稿，否则照上一条 AI 回复
        inputActions.setDraft(text ? '/redlight ' + text : '/redlight')
        inputActions.submit()
      }

      return h('button', {
        type: 'button',
        onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        title: '检测输入框里的文本风险（红黄灯，草稿为空则扫上一条 AI 回复）',
        'aria-label': '检测输入框里的文本风险（草稿为空则扫上一条 AI 回复）',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          padding: '2px 10px',
          fontSize: '12px',
          lineHeight: '20px',
          color: hover ? '#c0392b' : '#8a8a8a',
          border: '1px solid rgba(192,57,43,0.45)',
          borderRadius: '999px',
          cursor: 'pointer',
          transition: 'color 120ms ease, background 120ms ease, border-color 120ms ease',
          background: hover ? 'rgba(192,57,43,0.10)' : 'transparent',
        },
      },
        h('span', { style: { display: 'block', flex: 'none', fontSize: '13px' } }, '🚦'),
        '查风险',
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'redlight-observer-button', order: 7 },
            RedlightButton,
          ),
        )
      },
    }
  },
})
