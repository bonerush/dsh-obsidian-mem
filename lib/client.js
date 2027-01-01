/* global window, document */

window.__ModuleLoader__.load({
  id: 'dsh-obsidian-mem',
  factory: (require, options) => {
    const React = require('react')
    const h = React.createElement
    function detectLocale() {
      if (typeof window === 'undefined') return 'zh'
      const tags =
        typeof navigator === 'undefined'
          ? []
          : Array.isArray(navigator.languages) && navigator.languages.length > 0
            ? navigator.languages
            : typeof navigator.language === 'string'
              ? [navigator.language]
              : []
      for (const tag of tags) {
        const base = String(tag).trim().toLowerCase().split(/[-_]/u)[0]
        if (base === 'zh' || base === 'en') return base
      }
      return tags.length > 0 ? 'en' : 'zh'
    }
    const LOCALE_KEY = 'dsh-obsidian-mem:locale'
    let locale = (() => {
      if (typeof localStorage === 'undefined') return detectLocale()
      try {
        const s = localStorage.getItem(LOCALE_KEY)
        return s === 'en' || s === 'zh' ? s : 'en'
      } catch {
        return detectLocale()
      }
    })()
    function setLocale(next) {
      locale = next === 'en' ? 'en' : 'zh'
      options?.onLocaleChange?.(locale)
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_KEY, locale)
      } catch {
        /* best-effort persistence */
      }
    }
    const t = (zh, en) => (locale === 'en' ? en : zh)
    const quantity = (n, one, many) => `${n} ${n === 1 ? one : many}`
    const DISPLAY = { arrows: false, text: 0, size: 1, width: 1, label: 1 }
    const FORCES = {
      center: 1 - Math.log(0.109) / Math.log(0.01),
      repel: 10,
      link: 1,
      distance: 250,
    }
    const FILTER = { search: '', tags: false, attachments: false, existing: false, orphans: true }
    const types = {
      decision: '#7b8ea6',
      convention: '#8ba084',
      gotcha: '#ab817c',
      doc: '#b39b6f',
      glossary: '#9a8aa0',
    }
    const typeStyle = Object.fromEntries(
      Object.entries(types).map(([id, color]) => ['--mem-' + id, color]),
    )
    const typeGroups = () =>
      Object.entries(types).map(([id, color]) => ({ query: '[type:' + id + ']', color }))
    const forceValue = (v) => (Math.pow(0.01, 1 - v) - 0.01) / 0.99
    // Match Obsidian's graph slots independently of the surrounding panel.
    const styles = [
      '.memgraph{--graph-controls-width:240px;--graph-text:light-dark(#222222,#dadada);--graph-line:light-dark(#dadada,#3f3f3f);--graph-node:light-dark(#5c5c5c,#b3b3b3);--graph-node-unresolved:light-dark(#ababab,#666666);--graph-node-focused:light-dark(#8a5cf5,#a68af9);--graph-node-tag:light-dark(#08b94e,#44cf6e);--graph-node-attachment:light-dark(#e0ac00,#e0de71);--interactive-accent:light-dark(#9873f7,#8a5cf5);--menu-background:light-dark(#f6f6f6,#282828);--menu-border-color:light-dark(#e4e4e4,#333);--field-background:light-dark(#fff,#2e2e2e);--hover-background:light-dark(#0000000d,#ffffff14);--error-color:var(--dsw-alias-state-error-primary,#cf4141);position:relative;width:100%;height:100%;min-height:240px;overflow:hidden;background:light-dark(#fff,#1c1c1c);color:var(--graph-text);font:15px/1.3 ui-sans-serif,-apple-system,system-ui,sans-serif}',
      ':is([data-theme=light],.theme-light) .memgraph{color-scheme:light}:is([data-ds-dark-theme]:not([data-ds-dark-theme=false]),[data-theme=dark],.dark,.theme-dark) .memgraph{color-scheme:dark}',
      '.memgraph .graph-view.color-fill{color:var(--graph-node)}.memgraph .graph-view.color-fill-focused{color:var(--graph-node-focused)}.memgraph .graph-view.color-fill-tag{color:var(--graph-node-tag)}.memgraph .graph-view.color-fill-attachment{color:var(--graph-node-attachment)}.memgraph .graph-view.color-fill-unresolved{color:var(--graph-node-unresolved);opacity:.5}',
      '.memgraph .graph-view.color-arrow{color:var(--graph-text);opacity:.5}.memgraph .graph-view.color-circle{color:var(--graph-node-focused)}.memgraph .graph-view.color-line{color:var(--graph-line)}.memgraph .graph-view.color-text{color:var(--graph-text)}.memgraph .graph-view.color-fill-highlight{color:var(--interactive-accent)}.memgraph .graph-view.color-line-highlight{color:var(--interactive-accent)}',
      '.memgraph *{box-sizing:border-box}.memgraph canvas{display:block;width:100%;height:100%;touch-action:none;outline:none}.memgraph button,.memgraph input,.memgraph select{font:inherit;color:inherit}',
      '.memgraph .graph-controls{position:absolute;right:12px;top:12px;width:var(--graph-controls-width);max-width:calc(100% - 24px);max-height:calc(100% - 16px);padding:0;overflow:auto;background:var(--menu-background);border-radius:8px;border:1px solid var(--graph-line);z-index:3;scrollbar-width:none}.memgraph .graph-controls:not(.is-close){box-shadow:0 1px 2px light-dark(#00000007,#0000001f),0 3.4px 6.7px light-dark(#0000000b,#0000002e),0 15px 30px light-dark(#00000012,#0000004d)}.memgraph .graph-controls.is-close{width:auto;background:light-dark(#fff,#1c1c1c);border-color:transparent;padding:6px}.memgraph .graph-controls.is-close .graph-control-section{display:none}',
      '.memgraph .clickable-icon{display:flex;align-items:center;justify-content:center;border:0;background:none;color:var(--graph-node);cursor:pointer;border-radius:8px;padding:4px}.memgraph .clickable-icon:hover,.memgraph .tree-item-self:hover{background:var(--hover-background);color:var(--graph-text)}.memgraph .clickable-icon svg{width:16px;height:16px;stroke-width:2}.memgraph .graph-controls-button{display:none}.memgraph .graph-controls.is-close :is(.mod-open,.mod-animate){display:flex;padding-inline:6px}.memgraph .mod-animate{margin-top:8px}',
      '.memgraph .graph-controls:not(.is-close) :is(.mod-close,.mod-reset){display:flex;position:absolute;top:6px;right:8px;z-index:1}.memgraph .graph-controls:not(.is-close) .mod-reset{right:36px}.memgraph .graph-control-section{padding:6px 12px;border-bottom:1px solid var(--menu-border-color)}.memgraph .graph-control-section:last-child{border-bottom:0}.memgraph .graph-control-section:last-child .tree-item-children{padding-bottom:16px}',
      '.memgraph .tree-item-self{display:flex;align-items:center;width:100%;padding:4px 0;gap:4px;margin:0 0 2px;border:0;border-radius:8px;background:none;color:var(--graph-node-unresolved);cursor:pointer;text-align:left;font-size:13px;line-height:1.3}.memgraph .tree-item-self svg{width:12px;height:12px;stroke-width:2.7}.memgraph .graph-control-section-header{color:var(--graph-text);font-weight:500}.memgraph .tree-item-children{padding:4px 0}.memgraph .setting-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;margin-bottom:4px}.memgraph .setting-item-name,.memgraph .setting-item-control{font-size:13px;line-height:1.3}',
      '.memgraph .setting-item.mod-slider{display:block;font-size:13px}.memgraph .setting-item-control{display:flex;align-items:center;gap:8px;padding-top:12px;min-height:32px}.memgraph .mod-slider output{font-variant-numeric:tabular-nums;min-width:28px}.memgraph input[type=range]{appearance:none;height:4px;flex:1;min-width:0;margin:2px;border:0;border-radius:5px;background:linear-gradient(to right,var(--interactive-accent) var(--progress),var(--graph-line) var(--progress));cursor:pointer}.memgraph input[type=range]::-webkit-slider-thumb{appearance:none;width:30px;height:18px;border:0;border-radius:20px;background:#fff;box-shadow:0 1px 6px #0003}.memgraph input[type=range]::-moz-range-thumb{width:30px;height:18px;border:0;border-radius:20px;background:#fff;box-shadow:0 1px 6px #0003}',
      '.memgraph .checkbox-container{position:relative;display:block;flex:none;width:36px;height:16px;border-radius:24px;cursor:pointer;background:var(--graph-line);box-shadow:inset 0 4px 10px #0001}.memgraph .checkbox-container.is-enabled{background:var(--interactive-accent)}.memgraph .checkbox-container:after{content:"";position:absolute;top:2px;left:2px;width:20px;height:12px;border-radius:12px;background:#fff;box-shadow:0 1px 3px #0003;pointer-events:none}.memgraph .checkbox-container.is-enabled:after{left:14px}.memgraph .checkbox-container input{display:block;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}.memgraph .checkbox-container:has(:focus-visible){outline:2px solid var(--interactive-accent);outline-offset:3px}',
      '.memgraph input[type=text],.memgraph input[type=search],.memgraph select{min-width:0;width:100%;height:30px;border:1px solid var(--menu-border-color);border-radius:5px;background:var(--field-background);color:inherit;font-size:13px;padding:4px 8px}.memgraph .search-input-container{position:relative;width:100%}.memgraph .search-input-container input{border-radius:100px;padding-left:30px}.memgraph .search-input-container svg{position:absolute;left:9px;top:7px;width:16px;height:16px;stroke-width:2;color:var(--graph-node);pointer-events:none}',
      '.memgraph .graph-color-group{display:flex;align-items:center;padding-bottom:6px;gap:0}.memgraph .graph-color-group input[type=color]{appearance:none;width:18px;height:18px;border:0;padding:0;margin:0 2px 0 6px;background:transparent;cursor:pointer}.memgraph input[type=color]::-webkit-color-swatch-wrapper{padding:0}.memgraph input[type=color]::-webkit-color-swatch{border:0;border-radius:50%}.memgraph .graph-color-button-container{margin:6px 0 10px}.memgraph .mod-cta,.memgraph .graph-preset{border:0;border-radius:7px;padding:6px 12px;font-size:13px;cursor:pointer;background:var(--menu-border-color)}.memgraph .graph-preset{color:var(--graph-node);background:none}.memgraph .graph-preset:hover,.memgraph .mod-cta:hover{background:var(--hover-background)}.memgraph .mod-playback{justify-content:flex-end}',
      '.memgraph .graph-message{position:absolute;left:20px;right:20px;top:45%;text-align:center;color:var(--graph-node);pointer-events:none}.memgraph .graph-message.error{color:var(--error-color)}.memgraph .graph-count{position:absolute;bottom:8px;left:50%;transform:translateX(-50%);width:max-content;max-width:95%;background:light-dark(#ffffffeb,#1c1c1ceb);padding:2px 6px;border-radius:6px;text-align:center;color:var(--graph-node);font-size:12px;pointer-events:none;font-variant-numeric:tabular-nums}',
    ].join('')
    /* panel-css:start */
    const PANEL_CSS = [
      // Reserve the page during the first import. The old two-row toolbar
      // would otherwise paint before the wide search field joins the tabs.
      '.mem-panel[data-stage][aria-busy=true] > :is(.mem-tabbar,.mem-searchbar){visibility:hidden}.mem-panel[data-stage][aria-busy=true]>.mem-view{position:absolute;inset:0;display:grid;place-items:center}',

      '.mem-panel{position:relative;display:flex;flex-direction:column;height:100%;min-height:240px;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.6;container-type:inline-size}.mem-panel::before{content:"";position:absolute;top:0;bottom:0;left:0;width:1px;background:var(--dsw-alias-border-l1);pointer-events:none}.mem-panel *{box-sizing:border-box;min-width:0}.mem-panel button,.mem-panel input,.mem-panel select{font:inherit;color:inherit}.mem-panel :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}.mem-panel .mem-display{font:var(--dsw-font-s-strong-14);letter-spacing:0}',
      '.mem-panel .mem-tabbar{display:flex;flex:0 0 auto;align-items:flex-end;justify-content:space-between;gap:8px;min-width:0;padding:8px 14px 0;background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-tabbar-meta{display:flex;flex:none;align-items:center;gap:2px;padding-bottom:1px;min-height:28px}.mem-panel .mem-clock{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-refresh,.mem-panel .mem-locale{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color 150ms ease,color 150ms ease}.mem-panel .mem-refresh:hover,.mem-panel .mem-locale:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.mem-panel .mem-refresh svg{width:15px;height:15px}.mem-panel .mem-locale svg{width:16px;height:16px}.mem-panel .mem-locale svg path{display:block}',
      '.mem-panel .mem-stamp{display:inline-flex;flex:none;align-items:center;gap:4px;min-height:19px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;font:var(--dsw-font-xxxs-strong-11);line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}.mem-panel .mem-stamp.is-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}.mem-panel .mem-stamp.is-warn{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)}.mem-panel .mem-stamp.is-err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}',
      '.mem-panel .mem-tabs{display:flex;flex-wrap:nowrap;flex:0 1 auto;align-items:flex-end;gap:2px;min-width:0}.mem-panel .mem-tab{position:relative;display:flex;flex:0 1 auto;align-items:center;justify-content:center;gap:6px;height:36px;min-width:0;max-width:180px;margin-bottom:-1px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-bottom-color:transparent;border-radius:10px 10px 0 0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-strong-12);line-height:1;white-space:nowrap;cursor:pointer;z-index:0;transition:background-color 150ms ease,color 150ms ease}.mem-panel .mem-tab::after{content:"";position:absolute;left:0;right:0;top:-8px;bottom:0}.mem-panel .mem-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.mem-panel .mem-tab[aria-selected="true"]{z-index:2;background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l1);border-bottom-color:var(--dsw-alias-bg-base);box-shadow:var(--dsw-shadow-lv1);color:var(--dsw-alias-label-primary)}.mem-panel .mem-tab-icon{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:16px;height:16px}.mem-panel .mem-tab-icon svg{width:16px;height:16px}.mem-panel .mem-tab-label{overflow:hidden;text-overflow:ellipsis}',
      '.mem-panel .mem-view{flex:1;overflow:auto;padding:8px 14px 32px;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent}.mem-panel .mem-view::-webkit-scrollbar{width:8px;height:8px}.mem-panel .mem-view::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:16px}.mem-panel .mem-view::-webkit-scrollbar-track{background:transparent}',
      '.mem-panel .mem-ledger{display:flex;flex-direction:column}.mem-panel .mem-ledger>*{animation:mem-enter 160ms cubic-bezier(.2,.7,.3,1) both}.mem-panel .mem-ledger>:nth-child(2){animation-delay:20ms}.mem-panel .mem-ledger>:nth-child(3){animation-delay:40ms}.mem-panel .mem-ledger>:nth-child(4){animation-delay:60ms}.mem-panel .mem-ledger>:nth-child(5){animation-delay:80ms}@keyframes mem-enter{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}@media (prefers-reduced-motion:reduce){.mem-panel .mem-ledger>*{animation:none}.mem-panel .mem-tab,.mem-panel .mem-refresh,.mem-panel .mem-locale,.mem-panel .mem-btn,.mem-panel .mem-action,.mem-panel .mem-search-submit,.mem-panel .mem-filter-option,.mem-panel .mem-review-open{transition:none}}',
      '.mem-panel .mem-viewhead{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 8px;padding:2px 0 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-viewhead-title{margin:0;font:var(--dsw-font-s-strong-14);line-height:1.3;letter-spacing:0;white-space:nowrap}.mem-panel .mem-viewhead-meta{margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
      '.mem-panel .mem-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px}.mem-panel .mem-action{display:inline-flex;align-items:center;min-height:32px;flex:none;padding:0 2px;border:0;background:none;color:var(--dsw-alias-state-business-primary);font:var(--dsw-font-xxxs-strong-11);line-height:1.5;cursor:pointer;white-space:nowrap;transition:color 150ms ease}.mem-panel .mem-action:hover{color:var(--dsw-alias-label-primary)}.mem-panel .mem-action:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-btn{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1;cursor:pointer;transition:background-color 150ms ease}.mem-panel .mem-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}.mem-panel .mem-btn:disabled{opacity:.55;cursor:default}.mem-panel .mem-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}.mem-panel .mem-btn-primary:hover{background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-btn-quiet{border-color:transparent;background:none;padding:0 4px;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-label{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-meta{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-notice{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-notice.is-stale{color:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-notice.is-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-notice.is-empty{justify-content:center;padding:18px 0;border:0;background:none}',
      '.mem-panel .mem-status{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-status.is-error{border-top-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-status.is-idle{color:var(--dsw-alias-label-secondary)}.mem-panel .mem-empty{padding:18px 0;text-align:center;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-skeleton{display:flex;flex-direction:column;gap:8px;padding-top:14px;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-skeleton span{height:10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-skeleton span:first-child{height:auto;background:none}.mem-panel .mem-more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px}',
      '.mem-panel .mem-action-status{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-action-status.is-error{color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-action-result{margin:0;padding-top:8px;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-action-result.is-error{color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-hot-state{font:var(--dsw-font-xxxs-11);line-height:1.6;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-hot-state.is-ok{color:var(--dsw-alias-state-success-primary)}.mem-panel .mem-hot-state.is-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-kpiline{display:flex;justify-content:space-evenly;margin-top:14px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}.mem-panel .mem-view>.mem-ledger>.mem-block:first-child>.mem-kpiline{margin-top:0}.mem-panel .mem-kpi{display:flex;flex:0 0 auto;flex-direction:column;align-items:center;gap:3px;padding:10px 10px 12px}.mem-panel .mem-kpi-label{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mem-panel .mem-kpi-line{display:flex;align-items:baseline;gap:3px;min-width:0}.mem-panel .mem-kpi-spark{display:block;width:120px;max-width:100%;height:14px;margin-top:5px;color:var(--dsw-alias-state-business-primary);opacity:.9}.mem-panel .mem-kpi-value{font-size:26px;font-weight:600;line-height:1;letter-spacing:0;font-variant-numeric:tabular-nums}.mem-panel .mem-kpi-unit{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-summary{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-border-l1)}.mem-panel .mem-summary-item{display:flex;flex-direction:column;gap:2px;justify-content:center;min-height:44px;padding:10px 12px;border:0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);text-align:left}.mem-panel .mem-summary-value{font:var(--dsw-font-xxs-strong-12);line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}.mem-panel .mem-summary-value.is-warn{color:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-summary-value.is-err{color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-section{margin-top:0}.mem-panel .mem-block{display:block;margin-top:24px}.mem-panel .mem-block:first-child{margin-top:0}.mem-panel .mem-section-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 8px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-section-head h2{margin:0;font:var(--dsw-font-xxs-strong-12);line-height:1.5;letter-spacing:0;color:var(--dsw-alias-label-secondary);white-space:nowrap}.mem-panel .mem-section-meta{margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-comp{display:flex;flex-direction:column;gap:10px;padding-top:12px}.mem-panel .mem-bar-track{display:flex;height:8px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-bar-fill{display:block;height:100%;background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-bar-fill+.mem-bar-fill{border-left:1px solid var(--dsw-alias-bg-base)}.mem-panel .mem-comp-legend{display:flex;flex-direction:column}.mem-panel .mem-comp-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto 34px;align-items:center;gap:8px;min-height:28px;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-comp-row:last-child{border-bottom:0}.mem-panel .mem-comp-dot{width:8px;height:8px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-comp-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);line-height:1.5}.mem-panel .mem-comp-value{text-align:right;font:var(--dsw-font-xxs-12);line-height:1.5;font-variant-numeric:tabular-nums}.mem-panel .mem-comp-pct{text-align:right;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-timeline{list-style:none;margin:0;padding:0}.mem-panel .mem-timeline-group{position:relative;display:grid;grid-template-columns:12px minmax(0,1fr);gap:10px;padding-top:10px}.mem-panel .mem-timeline-group:first-child{padding-top:14px}.mem-panel .mem-timeline-group::before{content:"";position:absolute;left:5px;top:0;bottom:0;width:1px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}.mem-panel .mem-timeline-group:first-child::before{top:6px}.mem-panel .mem-timeline-node{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;width:12px;height:12px;margin-top:2px;border:2px solid var(--dsw-alias-bg-base);border-radius:16px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}.mem-panel .mem-timeline-node svg{width:8px;height:8px}.mem-panel .mem-timeline-body{min-width:0;padding-bottom:10px}.mem-panel .mem-timeline-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}.mem-panel .mem-timeline-date{font:var(--dsw-font-xxs-strong-12);line-height:1.5;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}.mem-panel .mem-timeline-count{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-timeline-items{list-style:none;margin:2px 0 0;padding:0}.mem-panel .mem-timeline-item{display:grid;grid-template-columns:6px minmax(0,1fr);align-items:start;gap:8px;padding:4px 0}.mem-panel .mem-timeline-dot{width:6px;height:6px;margin-top:6px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-timeline-main{min-width:0}.mem-panel .mem-timeline-title{display:block;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mem-panel .mem-timeline-meta{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}.mem-panel .mem-timeline-more{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-searchbar{display:flex;align-items:center;gap:8px}.mem-panel > .mem-searchbar{flex:0 0 auto;padding:16px 14px 8px}.mem-panel .mem-search-field{display:flex;flex:1;align-items:center;gap:8px;height:40px;min-width:0;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:text}.mem-panel .mem-search-field:focus-within{border-color:var(--dsw-alias-state-business-primary);outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}.mem-panel .mem-search-icon{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-search-icon svg{width:16px;height:16px}.mem-panel .mem-search-input{flex:1;height:100%;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);line-height:1.6}.mem-panel .mem-search-input:focus-visible{outline:none}.mem-panel .mem-search-input::placeholder{color:var(--dsw-alias-label-secondary)}.mem-panel .mem-search-input::-webkit-search-cancel-button{-webkit-appearance:none;display:none}.mem-panel .mem-search-clear{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:16px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}.mem-panel .mem-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.mem-panel .mem-search-clear svg{width:13px;height:13px}.mem-panel .mem-search-submit{display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 14px;border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base);font:var(--dsw-font-xxs-strong-12);line-height:1;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease,color 150ms ease}.mem-panel .mem-search-submit:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-filter{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:baseline;gap:8px;padding-top:12px}.mem-panel .mem-filter-label{font:var(--dsw-font-xxxs-strong-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-filter-options{display:flex;flex-wrap:wrap;gap:8px}.mem-panel .mem-filter-option{display:inline-flex;align-items:center;min-height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-strong-11);line-height:1;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease,color 150ms ease,border-color 150ms ease}.mem-panel .mem-filter-option:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}.mem-panel .mem-filter-option[aria-pressed="true"]{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-results{list-style:none;margin:0;padding:0}.mem-panel .mem-result{display:flex;flex-direction:column;gap:2px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-result:last-child{border-bottom:0}.mem-panel .mem-result-main{overflow:hidden}.mem-panel .mem-result-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}.mem-panel .mem-result-title{flex:1;font:var(--dsw-font-xxs-strong-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mem-panel .mem-result-path{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}.mem-panel .mem-snippet{margin:4px 0 0;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.mem-panel .mem-snippet mark{padding:0 1px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent);color:inherit}.mem-panel .mem-chips{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.mem-panel .mem-chip{display:inline-flex;align-items:center;min-height:18px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-facts{display:grid;grid-template-columns:auto minmax(0,1fr);margin:10px 0 0}.mem-panel .mem-facts dt{padding:6px 8px 6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-facts dd{margin:0;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.5;font-variant-numeric:tabular-nums;word-break:break-word}.mem-panel .mem-rows{list-style:none;margin:0;padding:0}.mem-panel .mem-row{display:flex;align-items:baseline;gap:8px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}.mem-panel .mem-row:last-child{border-bottom:0}.mem-panel .mem-row-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mem-panel .mem-row-time{flex:0 0 auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-meter{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 8px;padding:10px 0}.mem-panel .mem-meter-head{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-meter-track{grid-column:1/-1;display:block;height:6px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-meter-fill{display:block;height:100%;border-radius:16px;background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-meter-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-digest{padding-top:2px}.mem-panel .mem-events{list-style:none;margin:0;padding:0}.mem-panel .mem-event{display:grid;grid-template-columns:10px minmax(0,1fr);align-items:baseline;gap:8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}.mem-panel .mem-event:last-child{border-bottom:0}.mem-panel .mem-event-dot{width:8px;height:8px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-sheet{position:absolute;inset:0;z-index:20;display:flex;align-items:flex-end}.mem-panel .mem-sheet-scrim{position:absolute;inset:0;background:color-mix(in srgb,var(--dsw-alias-bg-base) 60%,transparent)}.mem-panel .mem-sheet-panel{position:relative;width:100%;max-height:86%;overflow:auto;padding:18px;background:var(--dsw-alias-bg-overlay);border-top:1px solid var(--dsw-alias-border-l1);border-radius:16px 16px 0 0;box-shadow:var(--dsw-shadow-lv3)}.mem-panel .mem-sheet-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-sheet-title{margin:0;font:var(--dsw-font-s-strong-14);line-height:1.3;letter-spacing:0}.mem-panel .mem-sheet-body{padding-top:6px}.mem-panel .mem-sheet-fact{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-fact-value{font-variant-numeric:tabular-nums;word-break:break-word}.mem-panel .mem-sheet-effects{margin:10px 0 0;padding-left:16px;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-sheet-warning{margin:10px 0 0;color:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-sheet-error{margin:10px 0 0;color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-sheet-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:16px}',
      '.mem-panel .mem-sheet-confirm{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 16px;border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base);font:var(--dsw-font-xxs-strong-12);cursor:pointer}.mem-panel .mem-sheet-cancel{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);cursor:pointer}.mem-panel .mem-sheet-confirm:disabled,.mem-panel .mem-sheet-cancel:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-review{list-style:none;margin:0;padding:0}.mem-panel .mem-review-row{display:flex;flex-direction:column;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-review-row:last-child{border-bottom:0}.mem-panel .mem-review-open{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;width:100%;margin:0;padding:0;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:start;cursor:pointer;transition:background-color 150ms ease}.mem-panel .mem-review-open.is-static{cursor:default}.mem-panel button.mem-review-open:hover{background:var(--dsw-alias-interactive-bg-hover)}.mem-panel .mem-review-open:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}.mem-panel .mem-review-kind{display:inline-flex;flex:none;align-items:center;min-height:18px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary);white-space:nowrap}.mem-panel .mem-review-reason{flex:1 1 100%;margin:0;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mem-panel .mem-review-paths{flex:1 1 100%;margin:0;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}.mem-panel .mem-review-age{flex:0 0 auto;margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-review-actions{display:flex;flex:1 1 100%;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px}.mem-panel .mem-review-subhead{margin:14px 0 0;font:var(--dsw-font-xxxs-strong-11);line-height:1.5;letter-spacing:0;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-review-auto{margin:10px 0 0;font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-review-recent{list-style:none;margin:6px 0 0;padding:0}.mem-panel .mem-review-recent-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}.mem-panel .mem-review-recent-row:last-child{border-bottom:0}.mem-panel .mem-review-state{flex:0 0 auto;font:var(--dsw-font-xxxs-strong-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-review-by{flex:1 1 auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-sheet-markdown{max-height:280px;margin-top:10px;padding:10px 12px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);scrollbar-width:thin}.mem-panel .mem-md{margin:0;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.6;overflow-wrap:break-word}.mem-panel .mem-md>*:first-child{margin-top:0}.mem-panel .mem-md-h{margin:12px 0 5px;font:var(--dsw-font-xxs-strong-12);line-height:1.4;letter-spacing:0;color:var(--dsw-alias-label-primary)}.mem-panel .mem-md-h.is-h1,.mem-panel .mem-md-h.is-h2{font:var(--dsw-font-s-strong-14)}.mem-panel .mem-md-h.is-h3,.mem-panel .mem-md-h.is-h4{font:var(--dsw-font-xxs-strong-12)}.mem-panel .mem-md-h.is-h5,.mem-panel .mem-md-h.is-h6{font:var(--dsw-font-xxxs-strong-11)}.mem-panel .mem-md-p{margin:8px 0 0}.mem-panel .mem-md-list{margin:8px 0 0;padding-left:18px}.mem-panel .mem-md-list .mem-md-list{margin:2px 0 0}.mem-panel .mem-md-item{margin:2px 0 0;line-height:1.6}.mem-panel .mem-md-quote{margin:8px 0 0;padding:0 0 0 10px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.mem-panel .mem-md-hr{margin:12px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-md-code{margin:8px 0 0;padding:8px 10px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxxs-11);line-height:1.6;white-space:pre;scrollbar-width:thin}.mem-panel .mem-md-code code{font:inherit}.mem-panel .mem-md-inline-code{padding:0 4px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxxs-11)}.mem-panel .mem-md-link{color:var(--dsw-alias-link);text-decoration:underline;text-underline-offset:2px}.mem-panel .mem-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '.mem-panel .mem-heat{position:relative;display:flex;flex-direction:column;gap:8px;padding-top:14px}.mem-panel .mem-heat-scroll{overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent}.mem-panel .mem-heat-scroll::-webkit-scrollbar{height:8px}.mem-panel .mem-heat-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:16px}.mem-panel .mem-heat-scroll::-webkit-scrollbar-track{background:transparent}.mem-panel .mem-heat-canvas{position:relative;margin-inline:auto}.mem-panel .mem-heat-months{position:relative;height:14px;margin-left:14px;overflow:hidden}.mem-panel .mem-heat-month{position:absolute;top:0;font:var(--dsw-font-xxxs-11);line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap}.mem-panel .mem-heat-frame{display:grid;grid-template-columns:14px auto}.mem-panel .mem-heat-weekdays{position:sticky;left:0;display:grid;grid-template-rows:repeat(7,10px);gap:2px;padding-right:4px;background:var(--dsw-alias-bg-base);z-index:1}.mem-panel .mem-heat-weekdays::before{content:"";position:absolute;left:0;right:0;top:-14px;height:14px;background:var(--dsw-alias-bg-base)}.mem-panel .mem-heat-weekday{font:var(--dsw-font-xxxs-11);line-height:10px;color:var(--dsw-alias-label-secondary);text-align:right}.mem-panel .mem-heat-grid{display:grid;grid-template-rows:repeat(7,10px);grid-auto-flow:column;grid-auto-columns:10px;gap:2px}.mem-panel .mem-heat-cell{display:block;width:10px;height:10px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 16%,transparent)}.mem-panel .mem-heat-swatch{display:block;width:10px;height:10px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 16%,transparent)}.mem-panel .mem-heat-cell.is-void{background:transparent}.mem-panel .mem-heat-cell.is-l1,.mem-panel .mem-heat-swatch.is-l1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent)}.mem-panel .mem-heat-cell.is-l2,.mem-panel .mem-heat-swatch.is-l2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,transparent)}.mem-panel .mem-heat-cell.is-l3,.mem-panel .mem-heat-swatch.is-l3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,transparent)}.mem-panel .mem-heat-cell.is-l4,.mem-panel .mem-heat-swatch.is-l4{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 92%,transparent)}.mem-panel .mem-heat-tip{position:absolute;z-index:2;transform:translate(-50%,-100%);padding:4px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-shadow-lv1);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxxs-11);line-height:1.5;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums}.mem-panel .mem-heat-legend{display:flex;align-items:center;justify-content:flex-end;gap:4px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);line-height:1.6}.mem-panel .mem-heat-hint{margin-right:auto}.mem-panel .mem-heat-legend-label{margin:0 2px}',
      '.mem-panel .mem-flow{display:flex;flex-direction:column;gap:10px;padding-top:14px}.mem-panel .mem-flow-svg{display:block;width:100%;height:80px}.mem-panel .mem-flow-created{fill:color-mix(in srgb,var(--dsw-alias-state-success-primary) 70%,transparent)}.mem-panel .mem-flow-updated{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent)}.mem-panel .mem-flow-zero{stroke:var(--dsw-alias-border-l2);stroke-width:1;stroke-dasharray:2 2}.mem-panel .mem-flow-legend{display:flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);line-height:1.6}.mem-panel .mem-flow-swatch{display:block;width:8px;height:8px;border-radius:2px}.mem-panel .mem-flow-swatch.is-created{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 70%,transparent)}.mem-panel .mem-flow-swatch.is-updated{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent)}.mem-panel .mem-flow-legend-label{margin-right:8px}.mem-panel .mem-chart-empty{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:1.6}',
      '.mem-panel .mem-treemap{position:relative;height:148px;min-height:148px;margin-top:12px;overflow:hidden;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-treemap-tile{position:absolute;display:flex;flex-direction:column;justify-content:flex-end;gap:1px;padding:4px 5px;overflow:hidden;border:1px solid var(--dsw-alias-bg-base);border-radius:4px;color:var(--dsw-alias-label-primary)}.mem-panel .mem-treemap-tile.is-minor{justify-content:center;align-items:center;padding:0}.mem-panel .mem-treemap-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxxs-strong-11);line-height:1.35}.mem-panel .mem-treemap-value{font:var(--dsw-font-xxxs-11);line-height:1.35;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-treemap-tile.is-rank0{background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}.mem-panel .mem-treemap-tile.is-rank1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 78%,var(--dsw-alias-bg-base))}.mem-panel .mem-treemap-tile.is-rank2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 60%,var(--dsw-alias-bg-base))}.mem-panel .mem-treemap-tile.is-rank3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-bg-base))}.mem-panel .mem-treemap-tile.is-rank4{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 26%,var(--dsw-alias-bg-base))}.mem-panel .mem-treemap-tile.is-rank5{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,var(--dsw-alias-bg-layer-2))}.mem-panel .mem-treemap-tile.is-rank0 .mem-treemap-value{color:var(--dsw-alias-bg-base);opacity:.82}',
      '.mem-panel .mem-gauges{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-border-l1)}.mem-panel .mem-gauge{display:flex;flex-direction:column;gap:3px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1)}.mem-panel .mem-gauge-label{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-gauge-value{font:var(--dsw-font-xxs-strong-12);line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}.mem-panel .mem-gauge-track{display:block;height:4px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-gauge-fill{display:block;height:100%;border-radius:16px;background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-gauge-fill.is-ok{background:var(--dsw-alias-state-success-primary)}.mem-panel .mem-gauge-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-gauge-fill.is-err{background:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-figures{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-border-l1)}.mem-panel .mem-figures[data-columns="1"]{grid-template-columns:minmax(0,1fr)}.mem-panel .mem-figures[data-columns="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}.mem-panel .mem-figures[data-columns="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}.mem-panel .mem-figure{display:flex;flex-direction:column;align-items:center;gap:1px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);text-align:center}.mem-panel .mem-figure-value{font:var(--dsw-font-xxs-strong-12);line-height:1.4;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}.mem-panel .mem-figure-value.is-ok{color:var(--dsw-alias-state-success-primary)}.mem-panel .mem-figure-value.is-warn{color:var(--dsw-alias-state-warn-primary)}.mem-panel .mem-figure-value.is-err{color:var(--dsw-alias-state-error-primary)}.mem-panel .mem-figure-key{font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-stackbar{display:flex;flex-direction:column;gap:8px;margin-top:10px}.mem-panel .mem-stackbar-track{display:flex;height:8px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}.mem-panel .mem-stackbar-seg{display:block;height:100%}.mem-panel .mem-stackbar-seg+.mem-stackbar-seg{border-left:1px solid var(--dsw-alias-bg-base)}.mem-panel .mem-stackbar-legend{display:flex;flex-direction:column;gap:4px}.mem-panel .mem-stackbar-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:baseline;gap:8px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-stackbar-seg.is-seg0{background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-stackbar-seg.is-seg1{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}.mem-panel .mem-stackbar-seg.is-seg2{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 70%,transparent)}.mem-panel .mem-stackbar-seg.is-seg3{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 70%,transparent)}',
      '.mem-panel .mem-bars{display:flex;flex-direction:column;gap:6px;margin-top:10px}.mem-panel .mem-bar-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:8px}.mem-panel .mem-bar-name{min-width:44px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}.mem-panel .mem-bar-track{display:block;height:4px;overflow:hidden;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent)}.mem-panel .mem-bar-value{min-width:20px;text-align:right;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-bar-fill.is-seg0,.mem-panel .mem-comp-dot.is-seg0{background:var(--dsw-alias-state-business-primary)}.mem-panel .mem-bar-fill.is-seg1,.mem-panel .mem-comp-dot.is-seg1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base))}.mem-panel .mem-bar-fill.is-seg2,.mem-panel .mem-comp-dot.is-seg2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base))}.mem-panel .mem-bar-fill.is-seg3,.mem-panel .mem-comp-dot.is-seg3{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}.mem-panel .mem-bar-fill.is-seg4,.mem-panel .mem-comp-dot.is-seg4{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent)}.mem-panel .mem-bar-fill.is-seg5,.mem-panel .mem-comp-dot.is-seg5{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}.mem-panel .mem-comp-status{display:flex;align-items:baseline;gap:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-comp-status-label,.mem-panel .mem-comp-status-value{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-sankey{display:block;width:100%}.mem-panel .mem-sankey-svg{display:block;width:100%;height:200px}.mem-panel .mem-sankey-scroll{overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent;padding-bottom:2px}.mem-panel .mem-sankey-scroll::-webkit-scrollbar{width:8px;height:8px}.mem-panel .mem-sankey-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:4px}.mem-panel .mem-sankey-scroll::-webkit-scrollbar-track{background:transparent}.mem-panel .mem-sankey-canvas{display:block}.mem-panel .mem-sankey-node{fill:var(--dsw-alias-label-dimmed)}.mem-panel .mem-sankey-node.is-status{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 72%,transparent)}.mem-panel .mem-sankey-node.is-seg0{fill:var(--dsw-alias-state-business-primary)}.mem-panel .mem-sankey-node.is-seg1{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base))}.mem-panel .mem-sankey-node.is-seg2{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base))}.mem-panel .mem-sankey-node.is-seg3{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}.mem-panel .mem-sankey-node.is-seg4{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent)}.mem-panel .mem-sankey-node.is-seg5{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}.mem-panel .mem-sankey-node.is-seg6{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 55%,transparent)}.mem-panel .mem-sankey-node.is-seg7{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent)}.mem-panel .mem-sankey-link{fill:var(--dsw-alias-label-secondary);fill-opacity:.32}.mem-panel .mem-sankey-link.is-seg0{fill:var(--dsw-alias-state-business-primary);fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg1{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base));fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg2{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base));fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg3{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent);fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg4{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent);fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg5{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent);fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg6{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 55%,transparent);fill-opacity:.34}.mem-panel .mem-sankey-link.is-seg7{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);fill-opacity:.34}.mem-panel .mem-sankey-leader{stroke:var(--dsw-alias-border-l2);stroke-width:1;fill:none}.mem-panel .mem-sankey-label{font:var(--dsw-font-xxxs-11);fill:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.mem-panel .mem-sankey-value{font:var(--dsw-font-xxxs-strong-11);fill:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '@container (max-width:374px){.mem-panel .mem-tab-icon{display:none}.mem-panel .mem-tab{padding:0 8px;gap:4px}.mem-panel .mem-tabs{gap:1px}}@container (max-width:559px){.mem-panel .mem-kpiline{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));justify-content:normal}.mem-panel .mem-kpi:nth-child(2){border-left:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-kpi:nth-child(3){border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-kpi:nth-child(4){border-left:1px solid var(--dsw-alias-border-l1);border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-figures[data-columns="4"]{grid-template-columns:repeat(2,minmax(0,1fr))}}',
    ].join('')
    /* panel-css:end */
    async function rpc(url, headers, payload, fbZh, fbEn) {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
      let env
      try {
        env = await response.json()
      } catch {
        env = null
      }
      if (!response.ok || env?.ok !== true) {
        const err = new Error(env?.error?.message ?? t(fbZh, fbEn))
        err.code = env?.error?.code ?? 'unavailable'
        throw err
      }
      return env.value
    }
    const [JSON_CT, PANEL_HDR] = [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
    ]
    const post = (payload) =>
      rpc('obsidian-mem/graph', JSON_CT, payload, '图谱暂不可用', 'Graph unavailable')
    const settingsPost = (payload) =>
      rpc('obsidian-mem/settings', PANEL_HDR, payload, '配置接口不可用', 'Settings are unavailable')
    const ICONS = {
      settings: [
        'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915',
        [12, 12, 3],
      ],
      wand: [
        'm21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.21 1.21 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72',
        'm14 7 3 3',
        'M5 6v4',
        'M19 14v4',
        'M10 2v2',
        'M7 8H3',
        'M21 16h-4',
        'M11 3H9',
      ],
      reset: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
      close: ['M18 6 6 18', 'm6 6 12 12'],
      search: ['M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
      down: ['M6 9l6 6 6-6'],
      right: ['M9 6l6 6-6 6'],
      overview: ['M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
      graph: ['M8.6 7.5l6.8 4M8.6 16.5l6.8-4M6 9v6', [6, 6, 3], [6, 18, 3], [18, 12, 3]],
      health: ['M3 12h4l2.5-6 4 12 2.5-6H21'],
      refresh: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'],
    }
    const SVG_ATTRS = {
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    }
    const icon = (name) =>
      h(
        'svg',
        SVG_ATTRS,
        ...(ICONS[name] ?? []).map((s) =>
          Array.isArray(s)
            ? h('circle', { key: `circle:${s[0]}:${s[1]}:${s[2]}`, cx: s[0], cy: s[1], r: s[2] })
            : h('path', { key: s, d: s }),
        ),
      )
    const LOCALE_D =
      'M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z'
    const localeIcon = () =>
      h(
        'svg',
        { viewBox: '0 0 24 24', 'aria-hidden': true, focusable: 'false' },
        h('path', { fill: 'currentColor', d: LOCALE_D }),
      )
    // Compile once per search or color group. Most graphs have neither.
    function matcher(query) {
      const branches = query
        .toLowerCase()
        .split(/\s+OR\s+/i)
        .map((branch) =>
          (branch.match(/\[[^\]]+\]|(?:[^\s"]+|"[^"]*")+/g) ?? []).map((raw) => {
            const negative = raw.startsWith('-')
            const term = (negative ? raw.slice(1) : raw)
              .replace(/^\[|\]$/g, '')
              .replace(/"/g, '')
              .trim()
            const colon = term.indexOf(':')
            const field = colon < 0 ? '' : term.slice(0, colon)
            const value = term.slice(colon + 1).trim()
            return (node) => {
              let text
              if (field === 'type') text = node.type
              else if (field === 'tag') text = (node.tags ?? []).join(' ')
              else if (field === 'path') text = node.path
              else if (field === 'file') text = node.path.slice(node.path.lastIndexOf('/') + 1)
              return (
                String(text ?? node.title + ' ' + node.path)
                  .toLowerCase()
                  .includes(value) !== negative
              )
            }
          }),
        )
      return (node) => branches.some((terms) => terms.every((check) => check(node)))
    }
    function GraphCanvas({
      graph,
      display,
      forces,
      groups,
      active,
      visible,
      locale: localeTag,
      onError,
    }) {
      const [ref, state] = [
        React.useRef(null),
        React.useRef({ renderer: null, model: null, forces: null }),
      ]
      const styling = React.useMemo(() => {
        const degree = new Map()
        for (const e of graph.edges) {
          degree.set(e.source, (degree.get(e.source) ?? 0) + 1)
          degree.set(e.target, (degree.get(e.target) ?? 0) + 1)
        }
        const colors = new Map()
        const rules = groups
          .filter((g) => g.query.trim())
          .map((g) => ({ match: matcher(g.query), color: g.color }))
        if (rules.length)
          for (const node of graph.nodes) {
            const rule = rules.find((g) => g.match(node))
            if (rule) colors.set(node.id, rule.color)
          }
        return { degree, colors }
      }, [graph, groups])
      state.current.model = { graph, display, active, ...styling }
      state.current.forces = {
        centerStrength: forceValue(forces.center),
        repelStrength: forces.repel ** 3,
        linkStrength: forceValue(forces.link),
        linkDistance: forces.distance,
      }
      React.useEffect(() => {
        if (!visible) return undefined
        let [cancelled, renderer] = [false, undefined]
        void import('/obsidian-mem/graph-renderer.js')
          .then(({ createGraphRenderer }) => {
            if (cancelled) return
            renderer = createGraphRenderer(ref.current, onError, { locale })
            state.current.renderer = renderer
            renderer.update(state.current.model)
            renderer.setForces(state.current.forces)
          })
          .catch(() => {
            if (!cancelled) onError(t('图谱渲染暂不可用', 'Graph rendering unavailable'))
          })
        return () => {
          cancelled = true
          renderer?.destroy()
          state.current.renderer = null
        }
      }, [visible, localeTag])
      React.useEffect(
        () => void state.current.renderer?.update(state.current.model),
        [graph, display, active, styling],
      )
      React.useEffect(() => void state.current.renderer?.setForces(state.current.forces), [forces])
      const aria = t('可缩放的记忆关系图谱', 'Zoomable memory graph')
      return h('canvas', { ref, role: 'img', tabIndex: 0, 'aria-label': aria })
    }
    const usePollLoop = (enabled, intervalMs, tick, deps) =>
      React.useEffect(() => {
        if (!enabled) return undefined
        let [cancelled, loading] = [false, false]
        const run = async () => {
          if (loading || cancelled || document.hidden) return
          loading = true
          try {
            await tick(() => cancelled)
          } finally {
            loading = false
          }
        }
        void run()
        const timer = setInterval(run, intervalMs)
        document.addEventListener('visibilitychange', run)
        return () => {
          cancelled = true
          document.removeEventListener('visibilitychange', run)
          clearInterval(timer)
        }
      }, deps)
    const iconBtn = (className, title, onClick, child) =>
      h(
        'button',
        { key: className, type: 'button', className, onClick, title, 'aria-label': title },
        child,
      )
    function GraphView({ sessionId, visible, locale: localeTag, onMeta, refreshKey }) {
      const [scope, setScope] = React.useState('all')
      const [graph, setGraph] = React.useState({ nodes: [], edges: [], total: 0 })
      const [error, setError] = React.useState('')
      const [active, setActive] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const viewport = React.useRef(null)
      const useLayout = React.useLayoutEffect ?? React.useEffect
      useLayout(() => {
        // A docked sidebar may be narrow even in a full-size window.
        if (viewport.current?.clientWidth >= 720) setOpen(true)
      }, [])
      const [expanded, setExpanded] = React.useState({})
      const [filter, setFilter] = React.useState(FILTER)
      const [groups, setGroups] = React.useState([])
      const [display, setDisplay] = React.useState(DISPLAY)
      const [forces, setForces] = React.useState(FORCES)
      const [progression, setProgression] = React.useState(null)
      const cursor = React.useRef(0)
      const [restored, setRestored] = React.useState(false)
      const store = React.useRef(null)
      React.useEffect(() => {
        let live = true
        void import('/obsidian-mem/graph-settings.js')
          .then((mod) => {
            if (!live) return
            store.current = mod.createGraphSettingsStore({
              scope: 'all',
              filter: FILTER,
              groups: [],
              legacyGroups: typeGroups(),
              display: DISPLAY,
              forces: FORCES,
            })
            const s = store.current.read()
            setScope(s.scope)
            setFilter(s.filter)
            setGroups(s.groups)
            setDisplay(s.display)
            setForces(s.forces)
            setRestored(true)
          })
          .catch(() => setRestored(true))
        return () => {
          live = false
        }
      }, [])
      React.useEffect(() => {
        if (!restored) return
        store.current?.write({ scope, filter, groups, display, forces })
      }, [restored, scope, filter, groups, display, forces])
      usePollLoop(
        visible && sessionId,
        15000,
        async (isCancelled) => {
          try {
            const val = await post({ sessionId, scope, action: 'snapshot' })
            if (!isCancelled()) {
              setGraph((p) => (JSON.stringify(p) === JSON.stringify(val) ? p : val))
              setError('')
              onMeta({ updatedAt: Date.now(), graphSession: sessionId })
            }
          } catch (cause) {
            if (isCancelled()) return
            // A rejected area may no longer authorize any of the old labels.
            setGraph({ nodes: [], edges: [], total: 0 })
            setError(cause.message)
            onMeta({ error: true, graphSession: sessionId })
          }
        },
        [sessionId, scope, visible, refreshKey],
      )
      React.useEffect(() => {
        cursor.current = 0
        setActive([])
      }, [sessionId])
      usePollLoop(
        visible && sessionId && !graph.context,
        700,
        async (isCancelled) => {
          try {
            const val = await post({ sessionId, action: 'activity', cursor: cursor.current })
            if (isCancelled()) return
            cursor.current = val.cursor
            if (val.events.length)
              setActive((p) =>
                [...p, ...val.events].filter((ev) => Date.now() - ev.at < 3600).slice(-80),
              )
          } catch {
            /* ignore transient activity failure */
          }
        },
        [sessionId, visible, graph.context],
      )
      React.useEffect(() => {
        if (progression === null) return undefined
        const timer = setTimeout(
          () => setProgression((v) => (v + 1 >= graph.nodes.length ? null : v + 1)),
          50,
        )
        return () => clearTimeout(timer)
      }, [progression, graph.nodes.length])
      const filtered = React.useMemo(() => {
        const search = filter.search.trim() ? matcher(filter.search) : null
        let nodes =
          search || filter.existing
            ? graph.nodes.filter(
                (n) => (!search || search(n)) && (!filter.existing || n.type !== 'unresolved'),
              )
            : graph.nodes
        if (progression !== null) nodes = nodes.slice(0, progression)
        let edges = graph.edges
        if (nodes !== graph.nodes) {
          const ids = new Set(nodes.map((n) => n.id))
          edges = edges.filter((e) => ids.has(e.source) && ids.has(e.target))
        }
        if (filter.tags) {
          if (edges === graph.edges) edges = edges.slice()
          const tags = new Map()
          for (const n of nodes)
            for (const tag of n.tags ?? []) {
              const id = 'tag:' + tag
              tags.set(id, { id, path: '#' + tag, title: '#' + tag, type: 'tag' })
              edges.push({ source: n.id, target: id })
            }
          nodes = [...nodes, ...tags.values()]
        }
        if (!filter.orphans) {
          const ids = new Set(edges.flatMap((e) => [e.source, e.target]))
          nodes = nodes.filter((n) => ids.has(n.id))
        }
        if (graph.context) {
          const titles = {
            Project: t('项目目录', 'Project'),
            Docs: t('文档', 'Documents'),
            Decisions: t('决策', 'Decisions'),
            Conventions: t('约定', 'Conventions'),
            Pitfalls: t('踩坑', 'Pitfalls'),
          }
          nodes = nodes.map((n) => (n.type === 'hub' ? { ...n, directory: titles[n.title] } : n))
        }
        return { nodes, edges }
      }, [graph, filter, progression, localeTag])
      const button = (n, lbl, onClick, cls) =>
        iconBtn(`clickable-icon ${cls}`, lbl, onClick, icon(n))
      const section = (id, lbl, body) =>
        h(
          'div',
          { key: id, className: `graph-control-section mod-${id}` },
          h(
            'button',
            {
              className: 'tree-item-self',
              type: 'button',
              'aria-expanded': !!expanded[id],
              onClick: () => setExpanded((v) => ({ ...v, [id]: !v[id] })),
            },
            icon(expanded[id] ? 'down' : 'right'),
            h('span', { className: 'graph-control-section-header' }, lbl),
          ),
          expanded[id] && h('div', { className: 'tree-item-children' }, body),
        )
      const toggle = (lbl, checked, change, disabled = false) =>
        h(
          'label',
          { key: lbl, className: 'setting-item mod-toggle' },
          h('span', { className: 'setting-item-name' }, lbl),
          h(
            'span',
            { className: `checkbox-container${checked ? ' is-enabled' : ''}` },
            h('input', {
              type: 'checkbox',
              checked,
              disabled,
              'aria-label': lbl,
              onChange: (e) => change(e.target.checked),
            }),
          ),
        )
      const slider = (lbl, field, st, chg, min, max, step = 'any') =>
        h(
          'label',
          { key: lbl, className: 'setting-item mod-slider' },
          h('span', { className: 'setting-item-name' }, lbl),
          h(
            'span',
            { className: 'setting-item-control' },
            h('output', null, step === 1 ? String(st[field]) : st[field].toFixed(2)),
            h('input', {
              type: 'range',
              min,
              max,
              step,
              value: st[field],
              style: { '--progress': ((st[field] - min) / (max - min)) * 100 + '%' },
              'aria-label': lbl,
              onChange: (e) => chg((p) => ({ ...p, [field]: Number(e.target.value) })),
            }),
          ),
        )
      const play = () => setProgression(0)
      const reset = () => {
        setFilter(FILTER)
        setGroups([])
        setDisplay(DISPLAY)
        setForces(FORCES)
      }
      const setF = (k) => (v) => setFilter((c) => ({ ...c, [k]: v }))
      const updateGroup = (idx, patch) =>
        setGroups((gs) => gs.map((it, i) => (i === idx ? { ...it, ...patch } : it)))
      const headerBtns = [
        ['close', t('关闭', 'Close'), () => setOpen(false), 'graph-controls-button mod-close'],
        [
          'settings',
          t('打开图谱设置', 'Open graph settings'),
          () => setOpen(true),
          'graph-controls-button mod-open',
        ],
        ['wand', t('开始播放动画', 'Start animation'), play, 'graph-controls-button mod-animate'],
        ['reset', t('恢复默认设置', 'Reset to defaults'), reset, 'graph-controls-button mod-reset'],
      ].map(([n, l, cb, c]) => button(n, l, cb, c))
      const searchIn = h('input', {
        type: 'search',
        placeholder: t('搜索文件…', 'Search notes…'),
        value: filter.search,
        'aria-label': t('搜索文件', 'Search notes'),
        onChange: (e) => setF('search')(e.target.value),
      })
      const scopeSel = graph.context
        ? h('span', null, t('当前记忆范围', 'Current memory area'))
        : h(
            'select',
            {
              value: scope,
              style: { width: 108 },
              'aria-label': t('图谱范围', 'Graph scope'),
              onChange: (e) => setScope(e.target.value),
            },
            h('option', { value: 'all' }, t('全部记忆', 'All memories')),
            h('option', { value: 'project' }, t('当前项目', 'Current project')),
          )
      const filterKids = [
        h(
          'div',
          { className: 'setting-item mod-search-setting', key: 'search' },
          h('div', { className: 'search-input-container' }, icon('search'), searchIn),
        ),
        toggle(t('标签', 'Tags'), filter.tags, setF('tags')),
        toggle(t('附件', 'Attachments'), false, () => {}, true),
        toggle(
          t('仅显示已创建的笔记', 'Show created notes only'),
          filter.existing,
          setF('existing'),
        ),
        toggle(t('孤立文件', 'Orphans'), filter.orphans, setF('orphans')),
        h(
          'label',
          { className: 'setting-item', key: 'scope' },
          h('span', { className: 'setting-item-name' }, t('范围', 'Scope')),
          scopeSel,
        ),
      ]
      const groupRows = groups.map((group, index) => {
        const dropProps = {
          key: index,
          className: 'graph-color-group',
          draggable: true,
          onDragStart: (e) => e.dataTransfer.setData('text/plain', String(index)),
          onDragOver: (e) => e.preventDefault(),
          onDrop: (e) => {
            e.preventDefault()
            const from = Number(e.dataTransfer.getData('text/plain'))
            if (Number.isInteger(from) && from >= 0 && from < groups.length)
              setGroups((v) => {
                const n = [...v]
                n.splice(index, 0, ...n.splice(from, 1))
                return n
              })
          },
        }
        const qIn = h('input', {
          type: 'text',
          value: group.query,
          placeholder: t('输入查询…', 'Enter a query…'),
          'aria-label': t('颜色组查询 ', 'Color group query ') + (index + 1),
          onChange: (e) => updateGroup(index, { query: e.target.value }),
        })
        const cIn = h('input', {
          type: 'color',
          value: group.color,
          title: t('点击更换颜色，拖动调整顺序', 'Click to change color; drag to reorder'),
          'aria-label': t('颜色组颜色 ', 'Color group color ') + (index + 1),
          onChange: (e) => updateGroup(index, { color: e.target.value }),
        })
        const del = button(
          'close',
          t('删除颜色组 ', 'Delete color group ') + (index + 1),
          () => setGroups((v) => v.filter((_, i) => i !== index)),
          '',
        )
        return h('div', dropProps, qIn, cIn, del)
      })
      const forceSliders = [
        [t('图谱向心力', 'Center force'), 'center', 0, 1],
        [t('节点间的排斥力', 'Repel force'), 'repel', 0, 20],
        [t('相连节点间的吸引力', 'Link force'), 'link', 0, 1],
        [t('连线长度', 'Link distance'), 'distance', 30, 500, 1],
      ].map(([l, f, mn, mx, st]) => slider(l, f, forces, setForces, mn, mx, st))
      const scopeText = graph.unbound
        ? ''
        : graph.context
          ? t(' · 当前记忆范围', ' · Current memory area') +
            (graph.truncated ? t('（部分）', ' (sample)') : '')
          : scope === 'project'
            ? t(' · 当前项目', ' · Current project')
            : t(' · 全部记忆', ' · All memories')
      const countText =
        (locale === 'en'
          ? quantity(filtered.nodes.length, 'node', 'nodes') +
            ' · ' +
            quantity(filtered.edges.length, 'link', 'links')
          : filtered.nodes.length + ' 个节点 · ' + filtered.edges.length + ' 条连接') + scopeText
      const emptyMsg = !sessionId
        ? t('打开一个会话以查看记忆图谱', 'Open a session to see its memory graph')
        : graph.unbound
          ? t('当前项目尚未绑定记忆', 'This project has no memory bound yet')
          : graph.nodes.length
            ? t('没有匹配的节点，请调整图谱筛选', 'No matching nodes. Adjust the graph filters.')
            : t('暂无记忆', 'No memories yet')
      const cta = (clsName, key, lbl, onClick) =>
        h(
          'div',
          { className: clsName, key },
          h('button', { type: 'button', className: 'mod-cta', onClick }, lbl),
        )
      const addGroup = cta(
        'graph-color-button-container',
        'new',
        t('新建颜色组', 'New color group'),
        () => setGroups((v) => [...v, { query: '', color: '#8a5cf5' }]),
      )
      const canvasProps = {
        key: `${sessionId}:${scope}`,
        graph: filtered,
        display,
        forces,
        groups,
        active,
        visible,
        locale: localeTag,
        onError: setError,
      }
      const panelKids = [
        ...headerBtns,
        section('filter', t('筛选', 'Filters'), filterKids),
        section('color-groups', t('颜色组', 'Color groups'), [
          ...groupRows,
          addGroup,
          !groups.length &&
            h(
              'button',
              {
                key: 'types',
                type: 'button',
                className: 'graph-preset',
                onClick: () => setGroups(typeGroups()),
              },
              t('按记忆类型配色', 'Color by memory type'),
            ),
        ]),
        section('display', t('外观', 'Appearance'), [
          toggle(t('箭头', 'Arrows'), display.arrows, (arrows) =>
            setDisplay((v) => ({ ...v, arrows })),
          ),
          slider(t('文本透明度', 'Text opacity'), 'text', display, setDisplay, -3, 3, 0.1),
          slider(t('标题文字大小', 'Label size'), 'label', display, setDisplay, 0.4, 1.6, 0.05),
          slider(t('节点大小', 'Node size'), 'size', display, setDisplay, 0.1, 5),
          slider(t('连线粗细', 'Link thickness'), 'width', display, setDisplay, 0.1, 5),
          cta('setting-item mod-playback', 'play', t('播放动画', 'Play animation'), play),
        ]),
        section('forces', t('力度', 'Force'), forceSliders),
      ]
      const msgDiv = (c, m) => h('div', { className: c, role: 'status' }, m)
      return h(
        'div',
        { ref: viewport, className: 'memgraph' },
        h('style', null, styles),
        h(GraphCanvas, canvasProps),
        h(
          'div',
          {
            className: `graph-controls${open ? '' : ' is-close'}`,
            role: 'region',
            'aria-label': t('图谱设置', 'Graph settings'),
          },
          ...panelKids,
        ),
        error && msgDiv('graph-message error', error),
        !error && filtered.nodes.length > 0 && msgDiv('graph-count', countText),
        !error &&
          filtered.nodes.length === 0 &&
          progression === null &&
          msgDiv('graph-message', emptyMsg),
      )
    }
    const MEMORY_VIEWS = [
      { id: 'overview', label: '概览', icon: 'overview' },
      { id: 'graph', label: '图谱', icon: 'graph' },
      { id: 'health', label: '健康', icon: 'health' },
    ]
    const VIEW_LABELS_EN = { overview: 'Overview', graph: 'Graph', health: 'Health' }
    const viewLabel = (v) => (locale === 'en' ? VIEW_LABELS_EN[v.id] : v.label)
    const SEARCH_DEFAULTS = { query: '', scope: 'project', type: null, status: null, limit: 25 }
    const installSurface = () =>
      import('/obsidian-mem/memory-style.js')
        .then((mod) => mod.installMemoryStyles(document))
        .catch(() => undefined)
    function injectPanelCss() {
      if (
        typeof document === 'undefined' ||
        document.querySelector('style[data-plugin-css="dsh-obsidian-mem/panel"]') !== null
      )
        return
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-obsidian-mem/panel')
      style.textContent = PANEL_CSS
      document.head.appendChild(style)
    }
    const PanelNotice = ({ kind, children, retry }) => {
      const p = {
        className: 'mem-notice' + (kind === 'loading' ? '' : ' is-' + kind),
        role: kind === 'error' ? 'alert' : 'status',
        'aria-live': kind === 'error' ? undefined : 'polite',
      }
      return h(
        'div',
        p,
        h('span', null, children),
        retry
          ? h(
              'button',
              { type: 'button', className: 'mem-btn', onClick: retry },
              t('重试', 'Retry'),
            )
          : null,
      )
    }
    const tabbarClock = (value) => {
      const s = Number(value)
      if (!Number.isFinite(s) || s <= 0) return t('数据截至 —', 'Data as of —')
      const d = new Date(s)
      return (
        t('数据截至 ', 'Data as of ') +
        String(d.getHours()).padStart(2, '0') +
        ':' +
        String(d.getMinutes()).padStart(2, '0')
      )
    }
    function TabbarMeta({ meta, onRefresh, onLocale }) {
      const hasClock = meta !== null || onRefresh !== null
      let clock = '正在读取…'
      if (locale === 'en') clock = 'Loading…'
      if (meta !== null)
        clock = meta.error
          ? t('读取失败', 'Could not read')
          : meta.updatedAt > 0
            ? tabbarClock(meta.updatedAt)
            : !meta.loading
              ? t('数据截至 —', 'Data as of —')
              : clock
      return h(
        'div',
        { className: 'mem-tabbar-meta' },
        onLocale
          ? iconBtn('mem-locale', t('切换到英文', 'Switch to Chinese'), onLocale, localeIcon())
          : null,
        hasClock ? h('span', { className: 'mem-clock' }, clock) : null,
        onRefresh
          ? iconBtn(
              'mem-refresh',
              t('刷新记忆数据', 'Refresh memory data'),
              onRefresh,
              icon('refresh'),
            )
          : null,
      )
    }
    function MemoryTabs({ value, change, meta, onRefresh, onLocale }) {
      const refs = React.useRef([])
      const press = (e, i) => {
        const last = MEMORY_VIEWS.length - 1
        const next =
          {
            ArrowRight: i === last ? 0 : i + 1,
            ArrowLeft: i === 0 ? last : i - 1,
            Home: 0,
            End: last,
          }[e.key] ?? null
        if (next === null) return
        e.preventDefault()
        change(MEMORY_VIEWS[next].id)
        refs.current[next]?.focus()
      }
      const tab = (view, i) => {
        const p = {
          key: view.id,
          ref: (n) => (refs.current[i] = n),
          type: 'button',
          role: 'tab',
          id: `obsidian-mem-tab-${view.id}`,
          'aria-selected': value === view.id,
          'aria-controls': 'obsidian-mem-panel',
          tabIndex: value === view.id ? 0 : -1,
          className: 'mem-tab',
          onClick: () => change(view.id),
          onKeyDown: (e) => press(e, i),
        }
        return h(
          'button',
          p,
          h('span', { className: 'mem-tab-icon', 'aria-hidden': true }, icon(view.icon)),
          h('span', { className: 'mem-tab-label' }, viewLabel(view)),
        )
      }
      return h(
        'div',
        { className: 'mem-tabbar' },
        h(
          'div',
          { className: 'mem-tabs', role: 'tablist', 'aria-label': t('记忆视图', 'Memory view') },
          MEMORY_VIEWS.map(tab),
        ),
        h(TabbarMeta, {
          meta: meta ?? null,
          onRefresh: onRefresh ?? null,
          onLocale: onLocale ?? null,
        }),
      )
    }
    function MemoryPanel({ sessionId, visible }) {
      const [view, setView] = React.useState('overview')
      // A recent title may originate in a private note. Suppress the previous
      // session's value during render, before a new search effect can start.
      const [request, setSearch] = React.useState(null)
      const [input, remember] = React.useState(null)
      const search = request?.sessionId === sessionId ? request : null
      const draft = input?.sessionId === sessionId && !input?.paused ? (input?.value ?? '') : ''
      const setDraft = (value, contextKey) => remember({ sessionId, value, contextKey })
      const [views, setViews] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [attempt, setAttempt] = React.useState(0)
      const [meta, setMeta] = React.useState(null)
      const [refreshKey, setRefreshKey] = React.useState(0)
      const [localeValue, setLocaleValue] = React.useState(locale)
      const [searchField, report] = [React.useRef(null), React.useRef(null)]
      if (report.current === null) report.current = (next) => setMeta(next)
      const toggleLocale = () => {
        const next = locale === 'en' ? 'zh' : 'en'
        setLocale(next)
        setLocaleValue(next)
      }
      const useLayout = React.useLayoutEffect ?? React.useEffect
      useLayout(() => injectPanelCss(), [])
      React.useEffect(() => {
        if (!visible || views?.language === localeValue) return undefined
        let live = true
        // Keep the standalone views available during a rolling adapter update.
        void Promise.all([
          import('/obsidian-mem/memory-panel.js'),
          import('/obsidian-mem/memory-surface.js').catch(() => null),
          installSurface(),
        ])
          .then(([mod, surface]) => {
            if (live)
              setViews({
                language: localeValue,
                ...mod.createMemoryViews({ React, locale }),
                AreaView: surface?.createAreaView({ React, locale }),
              })
          })
          .catch(() => {
            if (live)
              setFailure(
                t(
                  '记忆面板模块无法加载；刷新页面后重试',
                  'Could not load the memory panel module; refresh the page and try again',
                ),
              )
          })
        return () => {
          live = false
        }
      }, [visible, attempt, localeValue])
      const retry = () => {
        setFailure('')
        setAttempt((c) => c + 1)
      }
      const leaveSearch = () => {
        setSearch(null)
        remember((prev) => (prev?.contextKey ? null : prev))
      }
      // Only a title copied from the current view needs revalidation.
      // Never clear a hand-edited query when a prior request resolves late.
      const checkTitle = (state) => {
        const key = search?.contextKey
        if (!key) return
        remember((prev) =>
          prev?.contextKey === key
            ? state === 'rejected'
              ? null
              : { ...prev, paused: state === 'hidden' }
            : prev,
        )
        if (state === 'rejected')
          setSearch((prev) => (prev?.contextKey === key ? { ...prev, query: '' } : prev))
      }
      const clearSearch = () => {
        setSearch(null)
        setDraft('')
      }
      const submitSearch = (
        txt,
        contextKey = input?.sessionId === sessionId ? input?.contextKey : undefined,
      ) => {
        const q = String(txt ?? '').trim()
        if (q !== '') setSearch({ ...SEARCH_DEFAULTS, query: q, sessionId, contextKey })
      }
      const chooseView = (next) => {
        leaveSearch()
        setView(next)
      }
      const refineSearch = (f, v, resetStatus = false) =>
        setSearch((c) =>
          c === null || !['scope', 'type', 'status'].includes(f)
            ? c
            : {
                ...c,
                [f]: v,
                ...(resetStatus ? { status: null } : {}),
                limit: SEARCH_DEFAULTS.limit,
              },
        )
      const widenSearch = (next) => setSearch((c) => (c === null ? c : { ...c, limit: next }))
      const jump = (target) =>
        target === 'search' ? searchField.current?.focus?.() : chooseView(target)
      const loadingMod = () =>
        failure
          ? h(PanelNotice, { kind: 'error', retry }, failure)
          : h(PanelNotice, { kind: 'loading' }, t('正在读取记忆…', 'Loading memories…'))
      let content
      if (!sessionId)
        content = h(
          PanelNotice,
          { kind: 'empty' },
          t('打开一个会话以查看记忆', 'Open a session to see its memories'),
        )
      else if (search !== null)
        content =
          views === null
            ? loadingMod()
            : h(views.SearchView, {
                sessionId,
                query: search.query,
                scope: search.scope,
                type: search.type,
                status: search.status,
                limit: search.limit,
                visible,
                contextual: Boolean(search.contextKey) || meta?.project?.state === 'context',
                contextKey: search.contextKey,
                onTitleCheck: checkTitle,
                onFilter: refineSearch,
                onLimit: widenSearch,
                onClose: leaveSearch,
              })
      // Drop old dashboard and workspace data before settings can change
      // the active scope. A return starts with a fresh verified overview.
      else if (!visible) content = null
      else if (view === 'graph')
        content = h(GraphView, {
          key: sessionId,
          sessionId,
          visible,
          locale: localeValue,
          refreshKey,
          onMeta: report.current,
        })
      else if (views === null) content = loadingMod()
      else
        content = h(view === 'overview' ? views.OverviewView : views.HealthView, {
          sessionId,
          visible,
          onJump: jump,
          AreaView: views.AreaView,
          onLookup: (title, contextKey) => {
            if (!contextKey) return
            setDraft(title, contextKey)
            submitSearch(title, contextKey)
            searchField.current?.focus?.()
          },
          onMeta: report.current,
          refreshKey,
        })
      const viewP = {
        className: 'mem-view',
        key:
          view === 'graph' && !search
            ? view
            : JSON.stringify([
                sessionId,
                views ? (search ? 'search' : view) : 'loading',
                search?.contextKey,
              ]),
        role: 'tabpanel',
        id: 'obsidian-mem-panel',
        'aria-labelledby': 'obsidian-mem-tab-' + view,
        tabIndex: 0,
      }
      return h(
        'div',
        {
          className: 'mem-panel',
          style: typeStyle,
          'data-stage': search ? 'search' : view,
          'aria-busy': !views && !failure && visible && view !== 'graph' ? true : undefined,
        },
        h(MemoryTabs, {
          value: view,
          change: chooseView,
          meta:
            search || (view === 'graph' ? meta?.graphSession !== sessionId : meta?.graphSession)
              ? null
              : meta,
          onRefresh: !search ? () => setRefreshKey((c) => c + 1) : null,
          onLocale: toggleLocale,
        }),
        h(SearchBox, {
          fieldRef: searchField,
          value: draft,
          onDraft: setDraft,
          onSubmit: submitSearch,
          onClear: clearSearch,
        }),
        h('div', viewP, content),
      )
    }
    function SearchBox({ fieldRef, value, onDraft, onSubmit, onClear }) {
      const clearBtn =
        value.trim() === ''
          ? null
          : iconBtn(
              'mem-search-clear',
              t('清空搜索', 'Clear search'),
              (e) => {
                e?.stopPropagation?.()
                onClear()
                fieldRef.current?.focus?.()
              },
              icon('close'),
            )
      const inputEl = h('input', {
        type: 'search',
        className: 'mem-search-input',
        ref: fieldRef,
        value,
        placeholder: t('搜索记忆…', 'Search memories…'),
        'aria-label': t('搜索记忆', 'Search memories'),
        onChange: (e) => onDraft(e.target.value),
        onKeyDown: (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onClear()
          }
        },
      })
      const focusField = (e) => {
        if (!(typeof e?.target?.closest === 'function' && e.target.closest('button') !== null))
          fieldRef.current?.focus?.()
      }
      const fieldBox = h(
        'div',
        { className: 'mem-search-field', onClick: focusField },
        h('span', { className: 'mem-search-icon', 'aria-hidden': true }, icon('search')),
        inputEl,
        clearBtn,
      )
      const onFormSubmit = (e) => {
        e.preventDefault()
        onSubmit(value)
      }
      return h(
        'form',
        { className: 'mem-searchbar', role: 'search', onSubmit: onFormSubmit },
        fieldBox,
        h(
          'button',
          { type: 'submit', className: 'mem-search-submit', 'aria-label': t('检索', 'Search') },
          t('检索', 'Search'),
        ),
      )
    }
    const PACKAGE_NAME = 'dsh-obsidian-mem'
    const [SETTINGS_POLL_MS, SETTINGS_POLL_TIMEOUT_MS] = [600, 20000]
    const SETTINGS_GROUPS = [
      {
        id: 'basic',
        title: ['常用设置', 'General'],
        paths: ['vaultPath', 'injectBrief', 'autoCapture'],
      },
      {
        id: 'curation',
        title: ['采集与整理', 'Capture & curation'],
        paths: ['captureIdleMs', 'autoCurate', 'autoReview', 'initGitOnCreate', 'ignoreGlobs'],
      },
      {
        id: 'budget',
        title: ['召回与上下文', 'Recall & context'],
        paths: [
          'bindHint',
          'briefBudgetChars',
          'briefConventionMode',
          'recallBudgetChars',
          'failureRecall',
          'eventRecall',
          'recallLearning',
          'hotCapacityChars',
          'hotArchiveRatio',
        ],
      },
      {
        id: 'distill',
        title: ['模型蒸馏', 'Model distillation'],
        prefix: 'distill.',
        hint: [
          'transport=host 时（默认），provider 填 DSH「设置 → 模型」里已添加的路由 ID，model 填该路由下的模型 ID；两项都留空时，使用最近一次对话的模型。transport=http 时直接调用 endpoint 指向的 OpenAI 兼容服务，它的 Base URL 与 API Key 写在这里，不写进 DSH 模型设置。',
          'With transport=host (the default), provider is a route ID added under DSH Settings → Models and model is a model on it; leave both empty to use the model from the latest conversation. With transport=http the form calls the OpenAI-compatible endpoint directly, so its Base URL and API key belong here rather than in DSH model settings.',
        ],
      },
      {
        id: 'retrieval',
        title: ['检索', 'Retrieval'],
        paths: ['indexBackend', 'retrievalEngine', 'contextSemantic'],
        prefix: 'retrievalProvider.',
        hint: [
          '本机原生 embed 服务用 embed 协议 + loopback；OpenAI 兼容的 embedding 服务用 openai 协议 + remote（此时不能开启重排）。远端模型的向量维度与本地不同，切换后要重建索引。',
          'Use the embed contract with loopback for a local plugin embedding service, or the openai contract with remote for an OpenAI-compatible embedding service (rerank cannot be on then). A remote model has different dimensions, so rebuild the index after switching.',
        ],
      },
      { id: 'other', title: ['其他', 'Other'] },
    ]
    const SETTINGS_LABELS = {
      vaultPath: ['记忆库路径', 'Memory vault path'],
      initGitOnCreate: ['新建记忆库时初始化 Git', 'Initialize Git when creating the vault'],
      injectBrief: ['自动召回', 'Automatic recall'],
      bindHint: ['未绑定项目提示', 'Unbound-project hint'],
      autoCapture: ['自动采集', 'Automatic capture'],
      captureIdleMs: ['采集空闲阈值（毫秒）', 'Capture idle threshold (ms)'],
      autoCurate: ['自动整理', 'Automatic curation'],
      autoReview: ['自动审阅提案', 'Automatic proposal review'],
      briefBudgetChars: ['简报预算（字符）', 'Brief budget (chars)'],
      briefConventionMode: ['约定索引模式', 'Convention index mode'],
      recallBudgetChars: ['召回预算（字符）', 'Recall budget (chars)'],
      failureRecall: ['失败触发召回', 'Failure-triggered recall'],
      eventRecall: ['本机工具事件召回', 'Local tool event recall'],
      recallLearning: ['本地恢复关联（仅 DSH）', 'Local recovery associations (DSH only)'],
      hotCapacityChars: ['热层容量（字符）', 'Hot zone capacity (chars)'],
      hotArchiveRatio: ['热层归档比例', 'Hot zone archive ratio'],
      'distill.provider': ['蒸馏服务提供方', 'Distillation provider'],
      'distill.model': ['蒸馏模型', 'Distillation model'],
      'distill.transport': ['蒸馏调用方式', 'Distillation transport'],
      'distill.egress': ['蒸馏出站范围', 'Distillation egress'],
      'distill.endpoint': ['蒸馏服务地址', 'Distillation endpoint'],
      'distill.apiStyle': ['蒸馏接口协议', 'Distillation API style'],
      'distill.apiKeyEnv': ['蒸馏 API Key 环境变量名', 'Distillation API key env var name'],
      'distill.maxItems': ['每批候选上限', 'Candidates per pass'],
      'distill.minConfidence': ['最低置信度', 'Minimum confidence'],
      'distill.maxInputChars': ['蒸馏输入上限（字符）', 'Distillation input limit (chars)'],
      'distill.maxOutputTokens': ['输出 token 上限', 'Output token limit'],
      'distill.timeoutMs': ['蒸馏超时（毫秒）', 'Distillation timeout (ms)'],
      'distill.maxRetries': ['最大重试次数', 'Maximum retries'],
      'distill.dryRun': ['试运行（不写入）', 'Dry run (write nothing)'],
      'distill.learnHabits': ['学习操作习惯', 'Learn operator habits'],
      indexBackend: ['索引后端', 'Index backend'],
      contextSemantic: ['统一模式本机语义检索', 'Local semantic search in unified mode'],
      retrievalEngine: ['检索引擎', 'Retrieval engine'],
      'retrievalProvider.enabled': ['启用检索服务', 'Enable the retrieval service'],
      'retrievalProvider.egress': ['检索出站范围', 'Retrieval egress'],
      'retrievalProvider.endpoint': ['检索服务地址', 'Retrieval service endpoint'],
      'retrievalProvider.apiStyle': ['检索接口协议', 'Retrieval API style'],
      'retrievalProvider.apiKeyEnv': ['检索 API Key 环境变量名', 'Retrieval API key env var name'],
      'retrievalProvider.model': ['检索向量模型', 'Retrieval embedding model'],
      'retrievalProvider.dimensions': ['向量维度', 'Embedding dimensions'],
      'retrievalProvider.timeoutMs': ['检索超时（毫秒）', 'Retrieval timeout (ms)'],
      'retrievalProvider.rerank': ['对候选重排', 'Rerank candidates'],
      ignoreGlobs: ['忽略的路径（每行一个）', 'Ignored paths (one per line)'],
    }
    const SETTINGS_HINTS_ZH = {
      vaultPath: '项目笔记和长期记忆保存在这个文件夹。',
      initGitOnCreate: '首次创建记忆库时顺便 git init，方便追溯笔记历史。',
      injectBrief: '需要时在对话中提示相关记忆。关闭后仍可手动查阅。',
      bindHint: '当前目录尚未绑定项目时，提醒你绑定一次。',
      autoCapture: '在获准的目录中保存经验。支持时，在本机记录提醒后的重试结果。',
      captureIdleMs: '连续多久没有新消息才触发采集（毫秒）。',
      autoCurate: '自动整理记忆：合并、归档、降级，但从不删除。',
      autoReview: '自动审阅蒸馏提案；关闭后提案留在收件箱等人工处理。',
      briefBudgetChars: '每轮注入简报的字符上限。',
      briefConventionMode: '约定索引的呈现方式：摘要一行一条，平铺则逐条展开。',
      recallBudgetChars: '每轮自动召回的字符上限。',
      failureRecall: '工具失败时额外召回一次，用旧踩坑帮你避免重复犯错。',
      eventRecall:
        '根据已确认的文件修改或连续失败在本机查找，每轮最多追加一条。失败提醒还需开启失败触发召回。',
      recallLearning:
        '需要开启自动采集并获准在当前目录采集。仅在同等匹配的本地踩坑之间排序。新增关联还需开启工具事件与失败触发召回，只记录提醒后同一操作恢复的先后关系。',
      hotCapacityChars: '常驻热层（_meta/hot.md）的字符上限；写满后归档最旧条目。',
      hotArchiveRatio: '热层占用超过该比例时开始归档最旧条目（0–1）。',
      'distill.provider': 'DSH「设置 → 模型」里已添加的路由 ID；与 model 同时填写或同时留空。',
      'distill.model': '该路由下的模型 ID；留空时使用最近一次对话的模型。',
      'distill.transport':
        'host：用 DSH 已挂载的模型路由；http：直接调用 OpenAI 兼容的 /chat/completions 端点（适合 Codex/CLI）。',
      'distill.egress':
        'loopback 只允许本机 127.0.0.1/::1；remote 是显式出站决定，允许任意 http(s) 主机。',
      'distill.endpoint':
        'API 基址，写到版本路径为止（如 …/compatible-mode/v1），不要带 /chat/completions；transport 为 http 时必填。',
      'distill.apiStyle': '线上协议；目前只支持 OpenAI 兼容的 chat completions SSE。',
      'distill.apiKeyEnv':
        '存放 API Key 的环境变量名（不是 Key 本身），如 QWEN_API_KEY；留空则不带 Authorization。',
      'distill.maxItems': '每批蒸馏最多产出多少条候选。',
      'distill.minConfidence': '低于该置信度的候选会被丢弃（0–1）。',
      'distill.maxInputChars': '一次蒸馏最多读入的会话字符数，超出会截断。',
      'distill.maxOutputTokens': '模型单次最多生成的 token 数；上限 4000。',
      'distill.timeoutMs': '单次蒸馏请求的超时；远端大模型建议 300000。',
      'distill.maxRetries': '失败后最多重试几次。',
      'distill.dryRun': '只产出提案、不写入记忆库，用来安全试跑。',
      'distill.learnHabits': '从对话里学习你的操作习惯（习惯：指令）。',
      indexBackend: '索引存储方式：自动选择、SQLite FTS5，或直接扫描文件。',
      contextSemantic: '统一记忆自动沿用已启用的本机向量服务。没有可用服务时按关键词查找。',
      retrievalEngine: '检索方式：词法（FTS）、稀疏向量，或两者混合。',
      'retrievalProvider.enabled': '启用外部 embedding 服务；关闭时只用词法检索。',
      'retrievalProvider.egress':
        'loopback 只允许本机 127.0.0.1/::1；remote 允许任意 http(s) 主机。',
      'retrievalProvider.endpoint':
        'embed 协议填插件向量服务基址（如 http://127.0.0.1:8790）；openai 协议填兼容 /v1 基址。',
      'retrievalProvider.apiStyle':
        'embed：插件原生 /embed 契约；openai：OpenAI 兼容 /embeddings。openai 下不能开启重排。',
      'retrievalProvider.apiKeyEnv':
        '存放 API Key 的环境变量名（不是 Key 本身）；缺失时直接报 provider-credential。',
      'retrievalProvider.model': 'embedding 模型 ID；本地服务可写它对外提供的模型名。',
      'retrievalProvider.dimensions': '向量维度，必须与模型输出一致；换远端模型前要重建索引。',
      'retrievalProvider.timeoutMs': '单次 embedding 请求的超时（毫秒）。',
      'retrievalProvider.rerank': '对召回候选做重排；openai 协议下不可用。',
      ignoreGlobs: '不参与采集和索引的路径模式，每行一个。',
    }
    const SETTINGS_HINTS_EN = {
      vaultPath: 'Project notes and long-term memories are stored in this folder.',
      initGitOnCreate:
        'Run git init when the vault is first created, so note history can be traced.',
      injectBrief:
        'Suggest relevant memories during a conversation. Manual search stays available when off.',
      bindHint: 'Remind you to bind the project once when the working directory is unbound.',
      autoCapture:
        'Save memories in approved folders and record retry outcomes locally where supported.',
      captureIdleMs: 'How long a conversation must stay idle before capture runs (ms).',
      autoCurate: 'Curate memory automatically: merge, archive and downgrade — never delete.',
      autoReview:
        'Review distilled proposals automatically; when off they wait in the inbox for a human.',
      briefBudgetChars: 'Character limit for the brief injected each turn.',
      briefConventionMode:
        'How the convention index is presented: one summary line each, or expanded.',
      recallBudgetChars: 'Character limit for the recall injected each turn.',
      failureRecall: 'Trigger an extra recall when a tool fails, so recorded pitfalls can help.',
      eventRecall:
        'Look up confirmed edits or repeated failures locally. Add at most one hint per user turn. Failures also require failure-triggered recall.',
      recallLearning:
        'Requires automatic capture and permission here. Break ties between equally matched local pitfalls. Recording a successful retry after a hint also needs event and failure recall. This records sequence only.',
      hotCapacityChars:
        'Character limit of the always-injected hot file (_meta/hot.md); overflow is archived.',
      hotArchiveRatio:
        'Fraction of the hot capacity above which the oldest entries are archived (0–1).',
      'distill.provider':
        'Route ID added under DSH Settings → Models; set it with model or leave both empty.',
      'distill.model': 'Model ID on that route; empty uses the model from the latest conversation.',
      'distill.transport':
        "host uses DSH's mounted model route; http calls an OpenAI-compatible /chat/completions endpoint directly (for Codex/CLI).",
      'distill.egress':
        'loopback only permits this machine (127.0.0.1/::1); remote is an explicit egress decision allowing any http(s) host.',
      'distill.endpoint':
        'API base URL ending at the version path (e.g. …/compatible-mode/v1), without /chat/completions; required with transport http.',
      'distill.apiStyle': 'Wire protocol; currently OpenAI-compatible chat completions SSE only.',
      'distill.apiKeyEnv':
        'Name of the env var holding the API key (not the key), e.g. QWEN_API_KEY; empty sends no Authorization.',
      'distill.maxItems': 'Maximum candidates produced per distillation pass.',
      'distill.minConfidence': 'Candidates below this confidence are dropped (0–1).',
      'distill.maxInputChars':
        'Maximum conversation characters read in one pass; longer input is truncated.',
      'distill.maxOutputTokens': 'Maximum tokens the model may generate per call (capped at 4000).',
      'distill.timeoutMs':
        'Timeout for one distillation request; 300000 is reasonable for a large remote model.',
      'distill.maxRetries': 'Maximum retries after a failure.',
      'distill.dryRun': 'Produce proposals without writing to the vault — for safe trial runs.',
      'distill.learnHabits': 'Learn your working habits from conversations (习惯： directives).',
      indexBackend: 'Index storage: auto, SQLite FTS5, or scanning files directly.',
      contextSemantic:
        'Unified memory uses your enabled local embedding service when available and falls back to keyword search.',
      retrievalEngine: 'Retrieval mode: lexical (FTS), sparse vectors, or a hybrid of both.',
      'retrievalProvider.enabled':
        'Enable the external embedding service; off means lexical retrieval only.',
      'retrievalProvider.egress':
        'loopback only permits this machine (127.0.0.1/::1); remote allows any http(s) host.',
      'retrievalProvider.endpoint':
        'For embed give the plugin embedding base URL (e.g. http://127.0.0.1:8790); for openai give the /v1-compatible base.',
      'retrievalProvider.apiStyle':
        'embed: the plugin /embed contract; openai: OpenAI-compatible /embeddings. rerank cannot be on with openai.',
      'retrievalProvider.apiKeyEnv':
        'Name of the env var holding the API key (not the key); a missing one reports provider-credential.',
      'retrievalProvider.model':
        'Embedding model ID; a local service may accept the model name it serves.',
      'retrievalProvider.dimensions':
        'Vector dimensions, must match the model output; rebuilding the index is required before switching models.',
      'retrievalProvider.timeoutMs': 'Timeout for one embedding request (ms).',
      'retrievalProvider.rerank':
        'Rerank recall candidates; unavailable with the openai API style.',
      ignoreGlobs: 'Path patterns excluded from capture and indexing, one per line.',
    }
    const SETTINGS_ENUM_LABELS = {
      summary: ['摘要', 'Summary'],
      flat: ['平铺', 'Flat'],
      auto: ['自动', 'Auto'],
      sqlite: ['SQLite', 'SQLite'],
      scan: ['扫描', 'Scan'],
      lexical: ['词法', 'Lexical'],
      sparse: ['稀疏', 'Sparse'],
      hybrid: ['混合', 'Hybrid'],
      host: ['宿主模型（host）', 'Host model (host)'],
      http: ['HTTP 端点（http）', 'HTTP endpoint (http)'],
      loopback: ['本机回环（loopback）', 'Loopback (loopback)'],
      remote: ['远端服务（remote）', 'Remote (remote)'],
      'openai-chat': ['OpenAI 兼容对话（openai-chat）', 'OpenAI-compatible chat (openai-chat)'],
      embed: ['插件原生向量（embed）', 'Plugin embed contract (embed)'],
      openai: ['OpenAI 兼容向量（openai）', 'OpenAI-compatible embeddings (openai)'],
    }
    const SETTINGS_WRITE_REASONS = {
      'editor-unavailable': ['配置服务不可用', 'the config service is unavailable'],
      'entry-missing': ['未找到插件配置行', 'the plugin row was not found'],
      'layer-override': ['上层补丁覆盖了该配置行', 'a higher patch layer overrides the row'],
      'config-invalid': ['存储的配置无法通过校验', 'the stored configuration is invalid'],
    }
    const [BG1, B1, C1, C2, ERR] = [
      'var(--dsw-alias-bg-layer-1)',
      '1px solid var(--dsw-alias-border-l1)',
      'var(--dsw-alias-label-primary)',
      'var(--dsw-alias-label-secondary)',
      'var(--dsw-alias-state-error-primary)',
    ]
    const BTN_BASE = {
      padding: '5px 12px',
      borderRadius: '6px',
      background: BG1,
      color: C1,
      font: 'inherit',
      cursor: 'pointer',
    }
    const HINT_FONT = { margin: 0, fontSize: '12px', lineHeight: 1.6, color: C2 }
    const flexCol = (gap) => ({ display: 'flex', flexDirection: 'column', gap })
    const SETTINGS_STYLE = {
      section: { ...flexCol('12px'), color: C1, fontSize: '13px', lineHeight: 1.6 },
      control: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        border: B1,
        borderRadius: '9px',
        background: BG1,
        color: C1,
        font: 'inherit',
      },
      switchTrack: {
        position: 'relative',
        width: '38px',
        height: '22px',
        flexShrink: 0,
        padding: 0,
        border: 0,
        borderRadius: '999px',
        background: 'var(--dsw-alias-border-l2)',
        cursor: 'pointer',
        transition: 'background .15s ease',
        justifySelf: 'start',
      },
      switchTrackOn: { background: 'var(--dsw-alias-brand-primary)' },
      switchKnob: {
        position: 'absolute',
        top: '2px',
        left: '2px',
        width: '18px',
        height: '18px',
        borderRadius: '50%',
        background: '#ffffff',
        boxShadow: '0 1px 3px #0003',
        pointerEvents: 'none',
        transition: 'left .15s ease',
      },
      switchKnobOn: { left: '18px', background: 'var(--dsw-alias-bg-base)' },
      area: { minHeight: '72px', resize: 'vertical' },
      hint: HINT_FONT,
      groupHint: { ...HINT_FONT, margin: '0 0 8px' },
      notice: {
        margin: 0,
        padding: '8px 10px',
        border: B1,
        borderRadius: '8px',
        background: BG1,
        color: C2,
      },
      error: { margin: 0, color: ERR },
      success: { margin: 0, color: 'var(--dsw-alias-state-success-primary)' },
      button: { ...BTN_BASE, border: B1 },
      primary: {
        ...BTN_BASE,
        background: '#285af4',
        color: '#fff',
        border: '1px solid #2154ea',
        fontWeight: 600,
      },
      disabled: { opacity: 0.55, cursor: 'default' },
      fieldCell: { ...flexCol('5px'), minWidth: 0 },
      defaultHint: { fontSize: '11px', lineHeight: 1.5, color: C2 },
      fieldError: { margin: 0, fontSize: '11px', lineHeight: 1.5, color: ERR },
    }
    const settingsGroupOf = (path) =>
      SETTINGS_GROUPS.find(
        (g) =>
          (Array.isArray(g.paths) && g.paths.includes(path)) ||
          (typeof g.prefix === 'string' && path.startsWith(g.prefix)),
      )?.id ?? 'other'
    const settingsSummary = () =>
      h(
        'p',
        { style: { ...HINT_FONT, fontSize: '12px', margin: 0 } },
        t('记忆与整理配置', 'Memory & curation settings'),
      )
    const biPick = (map, k, fb) => (map[k] === undefined ? fb(k) : t(map[k][0], map[k][1]))
    const settingsLabel = (p) => biPick(SETTINGS_LABELS, p, String)
    const settingsHint = (p) =>
      SETTINGS_HINTS_ZH[p] === undefined ? null : t(SETTINGS_HINTS_ZH[p], SETTINGS_HINTS_EN[p])
    const settingsEnumLabel = (v) => biPick(SETTINGS_ENUM_LABELS, v, String)
    const settingsReasonLabel = (r) => biPick(SETTINGS_WRITE_REASONS, r, String)
    function settingsGetPath(values, path) {
      let node = values
      for (const k of String(path).split('.')) {
        if (node === null || typeof node !== 'object') return undefined
        node = node[k]
      }
      return node
    }
    function settingsSetPath(target, path, value) {
      const keys = String(path).split('.')
      let node = target
      for (const k of keys.slice(0, -1)) {
        if (node[k] === null || typeof node[k] !== 'object' || Array.isArray(node[k])) node[k] = {}
        node = node[k]
      }
      node[keys[keys.length - 1]] = value
    }
    const settingsClone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
    function settingsKindOf(field) {
      if (Array.isArray(field?.enum)) return 'enum'
      const type = String(field?.type ?? 'string')
      if (type === 'number' && field?.integer === true) return 'integer'
      if (type === 'boolean' || type === 'enum' || type === 'integer' || type === 'number')
        return type
      return type === 'stringArray' || type === 'array' ? 'stringArray' : 'string'
    }
    const settingsControlValue = (field, v) => {
      const k = settingsKindOf(field)
      if (k === 'boolean') return v === true
      if (k === 'stringArray') return Array.isArray(v) ? v.map(String).join('\n') : ''
      return v === undefined || v === null ? '' : String(v)
    }
    const settingsFieldValue = (field, control) => {
      const k = settingsKindOf(field)
      if (k === 'boolean') return control === true
      if (k === 'integer' || k === 'number') {
        const n = Number(control)
        return Number.isFinite(n) ? (k === 'integer' ? Math.trunc(n) : n) : control
      }
      return k === 'stringArray'
        ? String(control ?? '')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
        : String(control ?? '')
    }
    const mapFields = (fields, pick) =>
      Object.fromEntries(
        fields
          .map((f) => [String(f?.path ?? ''), f])
          .filter(([p]) => p !== '')
          .map(([p, f]) => [p, settingsControlValue(f, pick(p, f))]),
      )
    const settingsDraftOf = (fields, values) => mapFields(fields, (p) => settingsGetPath(values, p))
    const settingsDefaultsDraft = (fields, defaults, values) =>
      mapFields(fields, (p, f) => {
        const d = settingsGetPath(defaults, p)
        if (d !== undefined) return d
        return f && typeof f === 'object' && Object.hasOwn(f, 'default')
          ? f.default
          : settingsGetPath(values, p)
      })
    function settingsValuesOf(fields, draft, current, baseline) {
      const values = settingsClone(current) ?? {}
      for (const f of fields) {
        const p = String(f?.path ?? '')
        if (p && draft[p] !== baseline[p])
          settingsSetPath(values, p, settingsFieldValue(f, draft[p]))
      }
      return values
    }
    const SETTINGS_PAIR_RULE = ['distill.provider', 'distill.model']
    function settingsFieldError(field, control) {
      const kind = settingsKindOf(field)
      if (kind !== 'integer' && kind !== 'number') return null
      const raw = String(control ?? '').trim()
      const n = Number(raw)
      if (raw === '' || !Number.isFinite(n)) return t('请输入数字', 'Enter a number')
      if (kind === 'integer' && !Number.isInteger(n))
        return t('必须是整数', 'Must be a whole number')
      const bound = (val, bad, zhPre, enPre) =>
        typeof val === 'number' && bad ? t(`${zhPre} ${val}`, `${enPre} ${val}`) : null
      return (
        bound(
          field.min,
          field.exclusiveMin === true ? n <= field.min : n < field.min,
          field.exclusiveMin ? '必须大于' : '不能小于',
          field.exclusiveMin ? 'Must be greater than' : 'Must be at least',
        ) ??
        bound(
          field.max,
          field.exclusiveMax === true ? n >= field.max : n > field.max,
          field.exclusiveMax ? '必须小于' : '不能大于',
          field.exclusiveMax ? 'Must be less than' : 'Must be at most',
        )
      )
    }
    function settingsDefaultHint(field) {
      if (!field || typeof field !== 'object' || !Object.hasOwn(field, 'default')) return null
      const v = field.default
      if (v === null || typeof v === 'object') return null
      if (typeof v === 'boolean') return v ? t('开', 'on') : t('关', 'off')
      if (settingsKindOf(field) === 'enum') return settingsEnumLabel(v)
      return String(v) === '' ? t('空', 'empty') : String(v)
    }
    function settingsRoutePairBroken(fields, draft) {
      const projected = new Set(fields.map((f) => String(f?.path ?? '')))
      return (
        SETTINGS_PAIR_RULE.every((p) => projected.has(p)) &&
        (String(draft[SETTINGS_PAIR_RULE[0]] ?? '').trim() !== '') !==
          (String(draft[SETTINGS_PAIR_RULE[1]] ?? '').trim() !== '')
      )
    }
    function settingsReadOnlyNotice(payload) {
      const detail =
        payload.message === '' ? '' : t(`（${payload.message}）`, ` (${payload.message})`)
      const REASONS = {
        'workspace-read-only': t(
          '统一记忆的内嵌设置为只读。请打开本地设置面板进行修改。',
          'Embedded settings are read-only in unified memory. Open the local settings panel to make changes.',
        ),
        'layer-override':
          t(
            '当前配置来自上层 home 补丁（$DSH_HOME/cordis.patch.yml），它的优先级高于 profile 补丁，所以这个页面无法写入。请把该行配置移到 profile 的 cordis.patch.yml（并删除 home 补丁里的这一行），然后点击刷新。',
            'The configuration comes from the home patch layer ($DSH_HOME/cordis.patch.yml), which outranks the profile patch, so this page cannot write it. Move this row into the profile cordis.patch.yml (and delete it from the home patch), then refresh.',
          ) + detail,
        'entry-missing':
          t(
            '当前配置为只读：没有找到本插件的配置行。',
            'The configuration is read-only: no plugin row was found.',
          ) +
          t(
            '请确认插件已启用或重新安装后点击刷新。',
            ' Confirm the plugin is enabled or reinstall it, then refresh.',
          ) +
          detail,
        'editor-unavailable':
          t(
            '当前配置为只读：配置编辑服务不可用。',
            'The configuration is read-only: the config editing service is unavailable.',
          ) +
          t(
            '请在 profile 的 cordis.patch.yml 中修改。',
            ' Edit the profile cordis.patch.yml instead.',
          ) +
          detail,
      }
      if (payload.reason === 'config-invalid' || payload.readError !== '')
        return (
          t('存储的配置未通过校验：', 'The stored configuration failed validation: ') +
          (payload.readError !== ''
            ? payload.readError
            : payload.message || t('未知错误', 'unknown error')) +
          t(
            '。表单为只读；请修正 profile 的 cordis.patch.yml 后点击刷新。',
            '. The form is read-only; fix the profile cordis.patch.yml, then refresh.',
          )
        )
      if (REASONS[payload.reason]) return REASONS[payload.reason]
      const rTxt =
        payload.reason === ''
          ? ''
          : t(
              `（${settingsReasonLabel(payload.reason)}）`,
              ` (${settingsReasonLabel(payload.reason)})`,
            )
      return t('当前配置为只读', 'The configuration is read-only') + rTxt + detail + t('。', '.')
    }
    function SettingsSection() {
      React.useEffect(() => {
        if (typeof document !== 'undefined') void installSurface()
      }, [])
      const [readState, setReadState] = React.useState({ state: 'loading', message: '' })
      const [payload, setPayload] = React.useState(null)
      const [draft, setDraft] = React.useState({})
      const [baseline, setBaseline] = React.useState({})
      const [saveState, setSaveState] = React.useState(null)
      const [attempt, setAttempt] = React.useState(null)
      const alive = React.useRef(true)
      React.useEffect(() => () => void (alive.current = false), [])
      const failSave = (text) => setSaveState({ tone: 'error', text })
      async function read(options = {}) {
        const silent = options.silent === true
        if (!silent) setReadState({ state: 'loading', message: '' })
        try {
          const val = await settingsPost({ action: 'read' })
          if (!alive.current) return
          const fields = Array.isArray(val?.fields) ? val.fields : null
          if (fields === null)
            return setReadState({
              state: 'error',
              message: t(
                '配置接口返回的数据无法识别。',
                'The settings response has an unrecognized shape.',
              ),
            })
          const nextDraft = settingsDraftOf(fields, val.values)
          setPayload({
            fields,
            defaults: val.defaults,
            writable: val.writable !== false,
            reason: String(val.reason ?? ''),
            message: typeof val.message === 'string' ? val.message : '',
            readError: typeof val.readError === 'string' ? val.readError : '',
            values: settingsClone(val.values) ?? {},
          })
          setDraft(nextDraft)
          setBaseline(nextDraft)
          setReadState({ state: 'ready', message: '' })
          if (!silent) setSaveState(null)
        } catch (cause) {
          if (alive.current)
            setReadState({
              state: 'error',
              message: String(cause?.message ?? t('未知错误', 'Unknown error')),
            })
        }
      }
      React.useEffect(() => void read(), [])
      React.useEffect(() => {
        if (attempt === null) return undefined
        let [disposed, timer, waited] = [false, null, 0]
        const tick = async () => {
          if (disposed) return
          try {
            const val = await settingsPost({ action: 'status', attempt })
            if (disposed) return
            const state = String(val?.state ?? val?.status ?? 'pending')
            if (state === 'failed') {
              failSave(String(val?.message ?? t('插件重载失败。', 'The plugin failed to reload.')))
              return setAttempt(null)
            }
            if (state === 'applied') {
              setSaveState({
                tone: 'ok',
                text: t('已保存，插件已重载。', 'Saved; the plugin has reloaded.'),
              })
              setAttempt(null)
              return void read({ silent: true })
            }
          } catch {
            /* transient 404 while remounting */
          }
          waited += SETTINGS_POLL_MS
          if (waited >= SETTINGS_POLL_TIMEOUT_MS) {
            failSave(
              t(
                '未收到插件重载响应。请重启 DSH，或运行 mem_admin(action="diagnostics") 排查。',
                'No reload response arrived. Restart DSH, or run mem_admin(action="diagnostics") to inspect.',
              ),
            )
            setAttempt(null)
          } else timer = setTimeout(tick, SETTINGS_POLL_MS)
        }
        timer = setTimeout(tick, SETTINGS_POLL_MS)
        return () => {
          disposed = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [attempt])
      const dirty = Object.keys(draft).some((p) => !Object.is(draft[p], baseline[p]))
      const busy = attempt !== null || saveState?.tone === 'pending'
      const readOnly = payload !== null && (!payload.writable || payload.readError !== '')
      const fieldErrors = {}
      for (const f of payload?.fields ?? []) {
        const p = String(f?.path ?? '')
        const e = settingsFieldError(f, draft[p])
        if (e !== null) fieldErrors[p] = e
      }
      const pairBroken = payload !== null && settingsRoutePairBroken(payload.fields, draft)
      const invalid = Object.keys(fieldErrors).length > 0 || pairBroken
      const saveDisabled = payload === null || readOnly || invalid || !dirty || busy
      const update = (p, v) => setDraft((c) => ({ ...c, [p]: v }))
      async function save() {
        if (payload === null || readOnly || invalid || busy) return
        setSaveState({ tone: 'pending', text: t('正在保存…', 'Saving…') })
        try {
          const val = await settingsPost({
            action: 'save',
            values: settingsValuesOf(payload.fields, draft, payload.values, baseline),
          })
          if (!alive.current) return
          if (val?.attempt == null)
            return failSave(t('保存请求未被受理。', 'The save request was not accepted.'))
          setAttempt(val.attempt)
        } catch (cause) {
          if (alive.current) failSave(String(cause?.message ?? t('保存失败。', 'Saving failed.')))
        }
      }
      const S = SETTINGS_STYLE
      const label = t('插件配置', 'Plugin settings')
      const actBtn = (txt, dis, onClick, style = S.button) =>
        h('button', { type: 'button', style, disabled: dis, onClick }, txt)
      if (readState.state === 'loading')
        return h(
          'div',
          { className: 'mem-options', style: S.section, role: 'region', 'aria-label': label },
          h('p', { style: S.hint }, t('正在读取配置…', 'Loading configuration…')),
        )
      if (readState.state === 'error')
        return h(
          'div',
          { className: 'mem-options', style: S.section, role: 'region', 'aria-label': label },
          h(
            'p',
            { style: S.error },
            t('无法读取配置：', 'Could not read the configuration: ') + readState.message,
          ),
          actBtn(t('重试', 'Retry'), false, () => void read()),
        )
      const fields = payload?.fields ?? []
      const controlFor = (field, path, kind, value, id) => {
        const shared = { id, disabled: readOnly }
        const onChange = (e) => update(path, e.target.value)
        if (kind === 'boolean') {
          const on = value === true
          const trackStyle = {
            ...S.switchTrack,
            ...(on ? S.switchTrackOn : {}),
            ...(readOnly ? S.disabled : {}),
          }
          const swP = {
            ...shared,
            type: 'button',
            role: 'switch',
            'aria-checked': on,
            'aria-label': settingsLabel(path),
            style: trackStyle,
            onClick: () => update(path, !on),
          }
          return h(
            'button',
            swP,
            h('span', {
              key: 'knob',
              'aria-hidden': true,
              style: { ...S.switchKnob, ...(on ? S.switchKnobOn : {}) },
            }),
          )
        }
        if (kind === 'enum') {
          const opts = (Array.isArray(field.enum) ? field.enum : []).map((opt) =>
            h('option', { key: String(opt), value: String(opt) }, settingsEnumLabel(opt)),
          )
          return h(
            'select',
            { ...shared, style: S.control, value: String(value ?? ''), onChange },
            opts,
          )
        }
        if (kind === 'stringArray')
          return h('textarea', {
            ...shared,
            style: { ...S.control, ...S.area },
            rows: 4,
            value: value ?? '',
            onChange,
          })
        const num = kind === 'integer' || kind === 'number'
        const numProps = num
          ? {
              step: kind === 'integer' ? 1 : 'any',
              ...(typeof field.min === 'number' ? { min: field.min } : {}),
              ...(typeof field.max === 'number' ? { max: field.max } : {}),
            }
          : {}
        return h('input', {
          ...shared,
          type: num ? 'number' : 'text',
          style: S.control,
          value: value ?? '',
          ...numProps,
          onChange,
        })
      }
      const renderField = (field) => {
        const path = String(field?.path ?? '')
        const id = `obsidian-mem-setting-${path.replace(/\./gu, '-')}`
        const [hint, desc, err] = [
          settingsGroupOf(path) === 'basic' ? null : settingsDefaultHint(field),
          settingsHint(path),
          fieldErrors[path],
        ]
        const cell = h(
          'div',
          { style: S.fieldCell },
          controlFor(field, path, settingsKindOf(field), draft[path], id),
          desc === null ? null : h('span', { style: S.hint }, desc),
          hint === null
            ? null
            : h('span', { style: S.defaultHint }, t('默认：', 'Default: ') + hint),
          err === undefined ? null : h('p', { style: S.fieldError, role: 'alert' }, err),
        )
        return h(
          'div',
          { key: path, className: 'option-field' },
          h('label', { htmlFor: id }, settingsLabel(path)),
          cell,
        )
      }
      const groups = SETTINGS_GROUPS.map((g) => ({
        ...g,
        fields: fields.filter((f) => settingsGroupOf(String(f?.path ?? '')) === g.id),
      })).filter((g) => g.fields.length > 0)
      const saveToneStyle =
        saveState?.tone === 'error' ? S.error : saveState?.tone === 'ok' ? S.success : S.hint
      const pairErr = t(
        'distill.provider 与 distill.model 需要同时填写或同时留空。',
        'distill.provider and distill.model must be set together or left empty.',
      )
      const resetDraft = () => {
        setDraft(settingsDefaultsDraft(payload.fields, payload.defaults, payload.values))
        setSaveState(null)
      }
      // Disclosure changes only presentation. Keep one complete draft for
      // validation and saving, including overrides in closed sections.
      const summary = (name, error, changed = false) =>
        h(
          'summary',
          null,
          name,
          error
            ? h('span', { style: S.error }, t(' · 请检查', ' · Check values'))
            : changed && t(' · 未保存', ' · Unsaved'),
        )
      const section = (g) => {
        const main = g.id === 'basic'
        const name = t(...g.title)
        const broken =
          (g.id === 'distill' && pairBroken) || g.fields.some((f) => fieldErrors[f.path])
        return h(
          main ? 'section' : 'details',
          { key: g.id, className: 'option-group', 'aria-label': name },
          main ? h('h3', null, name) : summary(name, broken),
          g.hint ? h('p', { style: S.groupHint }, t(...g.hint)) : null,
          g.fields.map(renderField),
          g.id === 'distill' && pairBroken
            ? h('p', { style: S.fieldError, role: 'alert' }, pairErr)
            : null,
        )
      }
      const basic = groups.find((g) => g.id === 'basic')
      const advanced = groups.filter((g) => g !== basic)
      const changed = advanced.some((g) =>
        g.fields.some(({ path }) => !Object.is(draft[path], baseline[path])),
      )
      const vectors = draft.retrievalEngine === 'hybrid' && draft['retrievalProvider.enabled']
      return h(
        'div',
        { className: 'mem-options', style: S.section, role: 'region', 'aria-label': label },
        readOnly ? h('p', { style: S.notice }, settingsReadOnlyNotice(payload)) : null,
        basic && section(basic),
        vectors &&
          h(
            'p',
            { style: S.hint },
            draft['retrievalProvider.egress'] === 'remote'
              ? t(
                  '普通项目的检索会向远端服务发送查询和获准的笔记片段。',
                  'Project search sends queries and eligible passages to your remote service.',
                )
              : t(
                  '本机向量服务可收到查询和获准的笔记片段，包括本区私密笔记。',
                  'Your local embedding service can receive queries and eligible passages, including private notes in this area.',
                ),
          ),
        advanced.length > 0 &&
          h(
            'details',
            null,
            summary(t('高级设置', 'Advanced settings'), invalid, changed),
            h(
              'div',
              { style: S.section },
              advanced.map(section),
              !readOnly && actBtn(t('恢复默认', 'Reset to defaults'), busy, resetDraft),
            ),
          ),
        h(
          'div',
          { className: 'option-actions', 'data-idle': !readOnly && !dirty && !saveState },
          actBtn(t('刷新', 'Refresh'), readState.state !== 'ready', () => void read()),
          readOnly
            ? null
            : actBtn(
                t('保存', 'Save'),
                saveDisabled,
                () => void save(),
                saveDisabled ? { ...S.primary, ...S.disabled } : S.primary,
              ),
          saveState === null
            ? null
            : h(
                'p',
                { role: 'status', 'aria-live': 'polite', style: saveToneStyle },
                saveState.text,
              ),
        ),
      )
    }
    return {
      inject: ['betterSidebar'],
      apply(ctx) {
        ctx.effect(() =>
          ctx.betterSidebar.registerTab({
            id: 'obsidian-mem:graph',
            title: t('记忆', 'Memory'),
            description: t(
              '项目的记忆：概览、图谱、检索与健康',
              'Project memory: overview, graph, search and health',
            ),
            icon: (size) =>
              h(
                'svg',
                {
                  width: size,
                  height: size,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  style: { color: 'light-dark(#909090, #a3a3a3)' },
                  strokeWidth: 1.7,
                },
                h('path', { d: 'M6 9v6M8.6 7.5l6.8 4M8.6 16.5l6.8-4' }),
                ...[
                  [6, 6],
                  [6, 18],
                  [18, 12],
                ].map(([cx, cy]) => h('circle', { key: `${cx}:${cy}`, cx, cy, r: 3 })),
              ),
            order: 35,
            single: true,
            component: (props) =>
              h(MemoryPanel, { sessionId: props.scope?.sessionId, visible: props.visible }),
          }),
        )
        if (typeof ctx.inject === 'function')
          ctx.inject(['slots'], (scoped) =>
            scoped.slots.inject('plugins.bundle.config', () =>
              scoped.slots.register(
                { name: 'plugins.bundle.config', key: PACKAGE_NAME },
                (owner) => (owner?.view === 'summary' ? settingsSummary() : h(SettingsSection, {})),
              ),
            ),
          )
      },
    }
  },
})
