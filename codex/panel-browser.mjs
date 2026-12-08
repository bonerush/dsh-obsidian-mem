/* global window, document */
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
        const zh = locale === 'zh'
        const tab = (active, onClick, label) =>
          h('button', { type: 'button', 'aria-pressed': active, onClick }, label)
        return h(
          React.Fragment,
          null,
          h(
            'header',
            null,
            tab(!showSettings, () => setShowSettings(false), zh ? '记忆' : 'Memory'),
            tab(showSettings, () => setShowSettings(true), zh ? '设置' : 'Settings'),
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
