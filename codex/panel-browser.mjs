/* global window, document */

// Mounts the shared React browser shell driven by `adapters/panel-shell.mjs`'s
// generated `window.__ModuleLoader__` bootstrap.
;(() => {
  let updateLocale
  window.__codexMemoryHost = {
    onLocaleChange(locale) {
      updateLocale?.(locale)
    },
    onLoaded({ panel, settings }) {
      const React = window.React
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
              {
                type: 'button',
                'aria-pressed': showSettings,
                onClick: () => setShowSettings(true),
              },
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
})()
