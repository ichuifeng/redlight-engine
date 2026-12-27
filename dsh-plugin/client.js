window.__ModuleLoader__.load({
  id: 'dsh-redlight-observer-client',
  factory(require) {
    const React = require('react')

    function RedlightButton(props) {
      const { inputActions } = props
      const onClick = () => {
        inputActions.setDraft('/redlight')
        inputActions.submit()
      }
      return React.createElement(
        'button',
        {
          onClick,
          className: 'redlight-dock-btn',
          title: '检测当前会话的 AI 回复风险（红黄灯）',
          type: 'button',
        },
        '🚦 查风险',
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'redlight-observer', order: 7 },
            RedlightButton,
          ),
        )
      },
    }
  },
})
