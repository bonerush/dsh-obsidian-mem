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
      function ContextSettings({ zh, changed }) {
        const [value, setValue] = React.useState(null)
        const [status, setStatus] = React.useState('loading')
        const [confirm, setConfirm] = React.useState(false)
        const recallSwitch = React.useRef(null)
        const returnFocus = React.useRef(false)
        const label = (en, cn) => (zh ? cn : en)
        async function sync(action) {
          if (confirm) setConfirm(false)
          if (action || status !== 'loading') setStatus(action ? 'saving' : 'loading')
          try {
            const response = await window.fetch(
              '/codex/context',
              action
                ? {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-obsidian-mem-panel': '1' },
                    body: JSON.stringify({
                      action,
                      revision: value.revision,
                      ...(action === 'enable-history' ? { confirmHistory: true } : {}),
                    }),
                  }
                : { cache: 'no-store' },
            )
            if (response.status === 409) return setStatus('reload')
            const data = await response.json()
            if (!data.ok || !response.ok) throw Error()
            setValue(data.value)
            setStatus(action ? 'saved' : '')
            if (action) changed()
          } catch {
            setStatus('error')
          }
        }
        React.useEffect(() => {
          void sync()
        }, [])
        const busy = !value?.available || !['', 'saved'].includes(status)
        React.useEffect(() => {
          if (!confirm && !busy && returnFocus.current) {
            returnFocus.current = false
            recallSwitch.current?.focus()
          }
        }, [confirm, busy])
        const button = (caption, onClick, primary = false, autoFocus = false) =>
          h(
            'button',
            { type: 'button', onClick, autoFocus, className: primary ? 'is-primary' : '' },
            caption,
          )
        const toggle = (key, title, detail, on, off) =>
          h(
            'label',
            { className: 'codex-hook-row' },
            h('span', null, h('strong', null, title), h('small', null, detail)),
            h('input', {
              type: 'checkbox',
              role: 'switch',
              'aria-label': title,
              checked: !!value?.[key],
              disabled: busy || confirm,
              ref: key === 'history' ? recallSwitch : undefined,
              onChange: () => {
                if (key !== 'history' || value.history) return sync(value[key] ? off : on)
                returnFocus.current = true
                setStatus('')
                setConfirm(true)
              },
            }),
          )
        const messages = {
          error: label(
            'Check the vault and local policy, then reload.',
            '请检查库路径和本机设置，再重新读取。',
          ),
          reload: label('Settings changed in another window.', '另一窗口修改了设置，请重新读取。'),
          loading: label('Loading…', '正在读取…'),
          saving: label('Saving…', '正在保存…'),
          saved: label('Saved for this vault on this device', '本机已保存这座库的设置'),
        }
        const reason = {
          'local-map': label('Local mapping', '本机映射'),
          'legacy-pointer': label('Original project', '沿用已有指针'),
          worktree: label('Git worktree', 'Git 工作树'),
          personal: label('Personal notes', '个人笔记'),
          git: label('New Git repository', '首次写入时识别仓库'),
          blocked: label('Cannot verify this folder', '当前目录暂时无法核验'),
        }[value?.source]
        return h(
          'section',
          {
            className: 'codex-hooks codex-context',
            'aria-label': label('Memory scope', '记忆范围'),
          },
          toggle(
            'enabled',
            label('Unified memory · preview', '统一记忆 · 预览'),
            label(
              'Use this vault in new folders and keep existing pointers and notes. Turning this off or downgrading removes private note and project restrictions. To stop recommendations only, turn off recall below.',
              '新目录直接用这座库，已有指针和笔记原样保留。关闭统一记忆或换回旧版后，私密与排除限制不再适用。只想停用联想请关闭下方的历史跨项目联想。',
            ),
            'enable',
            'disable',
          ),
          value &&
            h(
              'div',
              { className: 'codex-hook-foot' },
              h('span', null, value.vault),
              value.available
                ? h('span', null, [value.project, value.folder, reason].filter(Boolean).join(' · '))
                : h(
                    'span',
                    null,
                    label('Choose an existing vault first.', '请先选一个已存在的库。'),
                  ),
            ),
          value?.enabled &&
            h(
              React.Fragment,
              null,
              toggle(
                'history',
                label('Recall across projects', '历史跨项目联想'),
                label(
                  'Suggest relevant lessons and decisions. Keep rules and tasks local.',
                  '参考其他项目的相关踩坑和已采纳决策。待办和约定留在原处。',
                ),
                'enable-history',
                'disable-history',
              ),
              confirm &&
                h(
                  'div',
                  {
                    className: 'codex-consent',
                    role: 'group',
                    onKeyDown: (event) => {
                      if (event.key === 'Escape') setConfirm(false)
                    },
                    'aria-label': label('Confirm sharing', '确认联想范围'),
                  },
                  h(
                    'strong',
                    null,
                    label(
                      'Allow references throughout this vault?',
                      '允许在这座库中跨项目引用历史吗？',
                    ),
                  ),
                  h(
                    'p',
                    null,
                    label(
                      'This covers past and future eligible notes in every folder on this device. Excluded projects and private notes stay out. Excerpts may reach the current model. Turn it off here at any time.',
                      '本机使用这座库的所有目录共用这次选择，适用于已有和未来符合条件的记录。排除项目和私密笔记不会参与。摘录可能随对话发送给当前模型，可随时在这里关闭。',
                    ),
                  ),
                  h(
                    'div',
                    null,
                    button(label('Not now', '暂不开启'), () => setConfirm(false), false, true),
                    button(
                      label('Allow for this vault', '允许此库联想'),
                      () => sync('enable-history'),
                      true,
                    ),
                  ),
                ),
              value.canExclude &&
                toggle(
                  'excluded',
                  label('Isolate this project', '隔离当前项目'),
                  label(
                    'Keep this project out of cross-project reads in unified mode.',
                    '统一模式下，阻止本项目与其他项目互相读取。',
                  ),
                  'exclude',
                  'include',
                ),
              toggle(
                'capture',
                label('Capture in new folders', '自动记录新目录'),
                label(
                  'Allow eligible new locations to use existing capture and model settings.',
                  '允许符合条件的新目录沿用已配置的自动采集和模型服务。仅手动保存时可保持关闭。',
                ),
                'enable-capture',
                'disable-capture',
              ),
            ),
          status &&
            h(
              'div',
              { className: 'codex-hook-foot', role: 'status' },
              messages[status],
              ['reload', 'error'].includes(status) &&
                button(label('Reload', '重新读取'), () => sync()),
            ),
        )
      }
      function App() {
        const [revision, resetPanel] = React.useState(0)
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
            h(panel, {
              key: revision,
              scope: { sessionId: 'codex-panel' },
              visible: !showSettings,
            }),
          ),
          showSettings
            ? h(
                'section',
                { className: 'settings-page codex-config' },
                h(
                  'div',
                  { className: 'settings-body' },
                  h(
                    'div',
                    { className: 'settings-index' },
                    h('h1', null, zh ? '设置' : 'Settings'),
                    h(
                      'nav',
                      { 'aria-label': zh ? '设置导航' : 'Settings navigation' },
                      [
                        ['.codex-context', zh ? '记忆范围' : 'Memory scope'],
                        ['.codex-hooks:not(.codex-context)', zh ? 'Codex 钩子' : 'Codex hooks'],
                        ['.mem-options', zh ? '插件配置' : 'Plugin settings'],
                      ].map(([selector, caption]) =>
                        h(
                          'button',
                          {
                            key: selector,
                            type: 'button',
                            onClick: (event) => {
                              const section = event.currentTarget
                                .closest('.settings-body')
                                .querySelector(selector)
                              if (!section) return
                              section.tabIndex = -1
                              section.focus({ preventScroll: true })
                              section.scrollIntoView({ block: 'start' })
                            },
                          },
                          caption,
                          h('span', { 'aria-hidden': true }, '↗'),
                        ),
                      ),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'settings-stack' },
                    h(ContextSettings, { zh, changed: () => resetPanel((n) => n + 1) }),
                    h(HookSettings, { zh }),
                    h('h2', null, zh ? '插件配置' : 'Plugin settings'),
                    h(settings),
                  ),
                ),
              )
            : null,
        )
      }
      window.ReactDOM.createRoot(document.getElementById('memory')).render(h(App))
    },
  }
})()
