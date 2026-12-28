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
      function HookSettings({ zh }) {
        const [state, setState] = React.useState(null)
        const [status, setStatus] = React.useState('loading')
        const [ready, setReady] = React.useState(false)
        const copy = (en, cn) => (zh ? cn : en)
        async function refresh(next) {
          if (next || status !== 'loading') setStatus(next ? 'saving' : 'loading')
          try {
            const response = await window.fetch(
              '/codex/hooks',
              next
                ? {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-obsidian-mem-panel': '1' },
                    body: JSON.stringify(next),
                  }
                : { cache: 'no-store' },
            )
            const data = await response.json()
            if (!response.ok || !data.ok) throw Error()
            setState(data.value)
            if (!next) setReady(data.captureReady)
            setStatus(next ? 'saved' : '')
          } catch {
            setStatus('error')
          }
        }
        React.useEffect(() => {
          void refresh()
        }, [])
        const busy = status === 'loading' || status === 'saving'
        const row = (name, label, desc) => {
          const disabled = busy || !state || (name !== 'enabled' && !state.enabled)
          return h(
            'label',
            { className: 'codex-hook-row' },
            h('span', null, h('strong', null, label), h('small', null, desc)),
            h('input', {
              type: 'checkbox',
              role: 'switch',
              'aria-label': label,
              disabled,
              checked: state?.[name] ?? false,
              onChange: () => refresh({ ...state, [name]: !state[name] }),
            }),
          )
        }
        const message = {
          loading: copy('Loading…', '正在读取…'),
          saving: copy('Saving…', '保存中…'),
          saved: copy('Saved · applies from the next event', '已保存，下个事件生效'),
          error: copy('Could not load or save.', '读取或保存失败。'),
        }[status]
        return h(
          'section',
          { className: 'codex-hooks', 'aria-label': copy('Codex hooks', 'Codex 钩子') },
          row(
            'enabled',
            copy('Codex hooks', 'Codex 钩子'),
            copy(
              'Only affects this plugin. MCP tools and global instructions stay available.',
              '仅影响本插件。关闭后，全局指令与 MCP 工具仍可用。',
            ),
          ),
          state?.enabled &&
            h(
              React.Fragment,
              null,
              row(
                'sessionStart',
                'SessionStart',
                copy(
                  'Startup guidance, brief and scheduled maintenance.',
                  '按需补充启动规程或简报，并检查到期维护。',
                ),
              ),
              row(
                'userPromptSubmit',
                'UserPromptSubmit',
                copy(
                  'Offer relevant notes to models using automatic recall.',
                  '为使用自动召回的模型提供相关笔记。',
                ),
              ),
              row(
                'stop',
                'Stop',
                ready
                  ? copy(
                      'Queue completed turns for background distillation.',
                      '完成回合后排队整理记忆。',
                    )
                  : copy(
                      'Automatic writes require capture and HTTP distillation with dry run off.',
                      '自动写入还需开启采集、配置 HTTP 整理并关闭试运行。',
                    ),
              ),
            ),
          h(
            'div',
            { className: 'codex-hook-foot' },
            h(
              'span',
              null,
              copy('Codex must also trust these hooks.', '钩子还需在 Codex 中受信任。'),
            ),
            h(
              'span',
              { role: 'status' },
              message,
              status === 'error'
                ? h(
                    'button',
                    { type: 'button', onClick: () => refresh() },
                    copy('Reload', '重新读取'),
                  )
                : null,
            ),
          ),
        )
      }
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
          showSettings
            ? h('section', { className: 'settings-page' }, h(HookSettings, { zh }), h(settings))
            : null,
        )
      }
      window.ReactDOM.createRoot(document.getElementById('memory')).render(h(App))
    },
  }
})()
