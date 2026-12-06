/* global window, document */

// Supply the two registration points used by the shared DSH browser bundle.
window.__ModuleLoader__ = {
  load({ factory }) {
    const React = window.React
    let panel
    let settings
    let updateLocale
    factory(() => React, { onLocaleChange: (locale) => updateLocale?.(locale) }).apply({
      effect: (register) => register(),
      betterSidebar: {
        registerTab: ({ component }) => {
          panel = component
        },
      },
      inject: (_services, apply) =>
        apply({
          slots: {
            inject: (_name, register) => register(),
            register: (_seat, component) => {
              settings = component
            },
          },
        }),
    })
    const h = React.createElement
    function App() {
      const [showSettings, setShowSettings] = React.useState(false)
      const [locale, setLocale] = React.useState(() => {
        try {
          return window.localStorage.getItem('dsh-obsidian-mem:locale') ?? 'en'
        } catch {
          return 'en'
        }
      })
      React.useEffect(() => {
        updateLocale = setLocale
        return () => {
          updateLocale = undefined
        }
      }, [])
      React.useEffect(() => {
        document.documentElement.lang = locale
      }, [locale])
      const isChinese = locale === 'zh'
      return h(
        React.Fragment,
        null,
        h(
          'header',
          null,
          h(
            'button',
            {
              type: 'button',
              'aria-pressed': !showSettings,
              onClick: () => setShowSettings(false),
            },
            isChinese ? '记忆' : 'Memory',
          ),
          h(
            'button',
            { type: 'button', 'aria-pressed': showSettings, onClick: () => setShowSettings(true) },
            isChinese ? '设置' : 'Settings',
          ),
        ),
        h(
          'section',
          { className: 'memory-page', hidden: showSettings },
          h(panel, { scope: { sessionId: 'codex-panel' }, visible: !showSettings }),
        ),
        showSettings ? h('section', { className: 'settings-page' }, h(settings)) : null,
      )
    }
    window.ReactDOM.createRoot(document.getElementById('memory')).render(h(App))
  },
}
