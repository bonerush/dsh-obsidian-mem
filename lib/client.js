/* global window, document */
// Source contracts and measured theme values: docs/obsidian-graph-source.md.
window.__ModuleLoader__.load({
  id: 'dsh-obsidian-mem',
  factory: (require, options) => {
    const React = require('react')
    const h = React.createElement
    // This asset is served on its own, so the zh/en rule lives inline instead of
    // importing lib/locale.js. It mirrors that module: the first zh/en tag in the
    // browser's preference wins; outside a browser the source locale stays zh, so
    // every default render is byte-identical to the Chinese one. In a browser the
    // panel still opens English, and a stored in-panel choice outranks the navigator.
    function detectLocale() {
      // Node ships a global navigator since v21 (language "en-US"), but the
      // DOM-less test harness is not a browser: no window means the source
      // locale, so every existing Chinese test assertion keeps its language.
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
        if (base === 'zh') return 'zh'
        if (base === 'en') return 'en'
      }
      return tags.length > 0 ? 'en' : 'zh'
    }
    // The host page is a browser, where the panel opens in English by default.
    // A stored in-panel choice outranks the navigator so the switch survives a
    // reload; without a store (the DOM-less Node harness) the detection above
    // stands, keeping every existing Chinese default render byte-identical.
    const LOCALE_KEY = 'dsh-obsidian-mem:locale'
    function storedLocale() {
      if (typeof localStorage === 'undefined') return detectLocale()
      try {
        const stored = localStorage.getItem(LOCALE_KEY)
        if (stored === 'en' || stored === 'zh') return stored
        return 'en'
      } catch {
        return detectLocale()
      }
    }
    let locale = storedLocale()
    // The switch never throws: a blocked store (private mode, quota) must leave the
    // panel switchable even when the choice cannot be remembered for next time.
    function setLocale(next) {
      locale = next === 'en' ? 'en' : 'zh'
      options?.onLocaleChange?.(locale)
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_KEY, locale)
      } catch {
        // The in-memory switch already landed; persistence is best-effort.
      }
    }
    // One-off copy: the shell has no keyed catalog, so each string is paired here
    // at its use. The Chinese literal stays visible for the source-shape tests.
    const t = (zh, en) => (locale === 'en' ? en : zh)
    const quantity = (count, one, many) => count + ' ' + (count === 1 ? one : many)
    // `label` is this panel's own setting: app.js has no label-size slider.
    // The default follows the user's revised preference on 2026-09-28.
    const DISPLAY = { arrows: false, text: 0, size: 1, width: 1, label: 0.85 }
    const FORCES = {
      center: 1 - Math.log(0.109) / Math.log(0.01),
      repel: 10,
      link: 1,
      distance: 250,
    }
    const FILTER = { search: '', tags: false, attachments: false, existing: false, orphans: true }
    // The five note types the vault protocol defines (`lib/memory-panel.js` filters on
    // the same list), coloured with Morandi's greyed, low-saturation tones so a graph
    // that is mostly type-coloured still reads as one muted palette instead of five
    // competing accents. They are ordinary colour-group defaults, not a renderer
    // branch: the query strings are Obsidian's type syntax, the swatches are editable
    // in the settings, delete removes them (nodes fall back to the theme's own node
    // colour), and Reset puts them back. Admin notes (hub, hot, session-log, method),
    // untyped notes and unresolved link targets deliberately keep the neutral colour.
    // Measured against the two theme node backgrounds (dark #1e1e1e, light #f6f6f6),
    // these five keep a 2.5–3.2:1 fill contrast on light and 4.9–6.2:1 on dark.
    const TYPE_GROUPS = [
      { query: '[type:decision]', color: '#7b8ea6' },
      { query: '[type:convention]', color: '#8ba084' },
      { query: '[type:gotcha]', color: '#ab817c' },
      { query: '[type:doc]', color: '#b39b6f' },
      { query: '[type:glossary]', color: '#9a8aa0' },
    ]
    // Fresh objects per call: the settings read hands this array to React state and
    // the store compares it against the record it is about to write.
    const initialGroups = () => TYPE_GROUPS.map((group) => ({ ...group }))
    const forceValue = (value) => (Math.pow(0.01, 1 - value) - 0.01) / 0.99
    // Obsidian resolves every graph colour from the computed style of hidden
    // `.graph-view.color-*` probes (app.js `MQ` + `testCSS`). Keep that contract,
    // and bind the same graph variables to this host's theme tokens so the graph
    // follows the app theme exactly as it follows an Obsidian theme.
    const styles = [
      '.memgraph{--graph-text:var(--dsw-alias-label-primary,var(--text-normal,#dadada));--graph-line:var(--dsw-alias-label-dimmed,var(--color-base-35,#3f3f3f));--graph-node:var(--dsw-alias-label-secondary,var(--text-muted,#b3b3b3));--graph-node-unresolved:var(--dsw-alias-label-tertiary,var(--text-faint,#666666));--graph-node-focused:var(--dsw-alias-link,var(--text-accent,#8a5cf5));--graph-node-tag:var(--dsw-alias-state-success-primary,var(--color-green,#44cf6e));--graph-node-attachment:var(--dsw-alias-state-warn-primary,var(--color-yellow,#e0de71));--interactive-accent:var(--dsw-alias-link,var(--color-accent,#8a5cf5));--menu-background:var(--dsw-alias-bg-layer-2,var(--background-secondary,#262626));--menu-border-color:var(--dsw-alias-border-l2,var(--background-modifier-border,#363636));--menu-border-width:1px;--field-background:var(--dsw-alias-bg-base,var(--background-primary,#1e1e1e));--label-tertiary:var(--dsw-alias-label-tertiary,var(--text-faint,#8b8f96));--hover-background:var(--dsw-alias-interactive-bg-hover,#ffffff14);--track-color:var(--dsw-alias-label-dimmed,var(--menu-border-color,#3f3f3f));--error-color:var(--dsw-alias-state-error-primary,var(--color-red,#fb464c));position:relative;width:100%;height:100%;min-height:240px;overflow:hidden;color:var(--graph-text);font:14px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,system-ui,sans-serif}',
      '.memgraph .graph-view.color-fill{color:var(--graph-node)}',
      '.memgraph .graph-view.color-fill-focused{color:var(--graph-node-focused)}',
      '.memgraph .graph-view.color-fill-tag{color:var(--graph-node-tag)}',
      '.memgraph .graph-view.color-fill-attachment{color:var(--graph-node-attachment)}',
      '.memgraph .graph-view.color-fill-unresolved{color:var(--graph-node-unresolved);opacity:.5}',
      '.memgraph .graph-view.color-fill-1,.memgraph .graph-view.color-fill-2,.memgraph .graph-view.color-fill-3,.memgraph .graph-view.color-fill-4,.memgraph .graph-view.color-fill-5,.memgraph .graph-view.color-fill-6{color:var(--graph-node)}',
      '.memgraph .graph-view.color-arrow{color:var(--graph-text);opacity:.5}',
      '.memgraph .graph-view.color-circle{color:var(--graph-node-focused)}',
      '.memgraph .graph-view.color-line{color:var(--graph-line)}',
      '.memgraph .graph-view.color-text{color:var(--graph-text)}',
      '.memgraph .graph-view.color-fill-highlight{color:var(--interactive-accent)}',
      '.memgraph .graph-view.color-line-highlight{color:var(--interactive-accent)}',
      '.memgraph *{box-sizing:border-box}.memgraph canvas{display:block;width:100%;height:100%;touch-action:none;outline:none}.memgraph button,.memgraph input,.memgraph select{font:inherit}',
      '.memgraph .graph-controls{position:absolute;right:12px;top:12px;width:240px;max-width:calc(100% - 24px);padding:0;overflow:auto;background:var(--menu-background);border-radius:8px;z-index:3}',
      '.memgraph .graph-controls:not(.is-close){max-height:calc(100% - 16px);border:var(--menu-border-width) solid var(--menu-border-color);box-shadow:0 2px 8px #0002}.memgraph .graph-controls::-webkit-scrollbar{display:none}',
      '.memgraph .graph-controls.is-close{width:auto;background:var(--menu-background);border:1px solid transparent;padding:6px}.memgraph .graph-controls.is-close .graph-control-section{display:none}',
      '.memgraph .clickable-icon{display:flex;align-items:center;justify-content:center;border:0;border-radius:4px;padding:4px;background:transparent;color:var(--label-tertiary);cursor:pointer}.memgraph .clickable-icon:hover{background:var(--hover-background)}',
      '.memgraph .clickable-icon svg{width:18px;height:18px;stroke-width:1.7}.memgraph .graph-controls-button{display:none}.memgraph .graph-controls.is-close .mod-open,.memgraph .graph-controls.is-close .mod-animate{display:flex}.memgraph .mod-animate{margin-top:8px}',
      '.memgraph .graph-controls:not(.is-close) .mod-close,.memgraph .graph-controls:not(.is-close) .mod-reset{display:flex;position:absolute;top:6px;right:8px;z-index:1}.memgraph .graph-controls:not(.is-close) .mod-reset{right:36px}',
      '.memgraph .graph-control-section{padding:6px 12px;border-bottom:1px solid var(--menu-border-color)}.memgraph .graph-control-section:last-child{border-bottom:0}.memgraph .graph-control-section:last-child .tree-item-children{padding-bottom:16px}',
      '.memgraph .tree-item-self{display:flex;align-items:center;width:100%;padding:4px 0;border:0;background:none;color:var(--graph-text);cursor:pointer;text-align:left;font-weight:500;gap:6px}.memgraph .tree-item-self svg{width:12px;height:12px;flex-shrink:0;color:var(--label-tertiary)}',
      '.memgraph .tree-item-children{padding:4px 0}.memgraph .setting-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 0;margin-bottom:4px}.memgraph .setting-item-name{font-size:14px}',
      '.memgraph .setting-item.mod-slider{display:block}.memgraph .setting-item-control{display:flex;align-items:center;gap:10px}.memgraph .mod-slider .setting-item-control{padding-top:12px;width:100%}.memgraph .mod-slider output{font-variant-numeric:tabular-nums;min-width:28px}',
      '.memgraph input[type=range]{appearance:none;width:100%;height:4px;background:var(--track-color);border-radius:4px;cursor:pointer;margin:8px 0;accent-color:var(--interactive-accent)}.memgraph input[type=range]::-webkit-slider-thumb{appearance:none;width:30px;height:18px;border:0;border-radius:20px;background:#fff;box-shadow:0 1px 5px #0003}.memgraph input[type=range]::-moz-range-thumb{width:30px;height:18px;border:0;border-radius:20px;background:#fff}',
      '.memgraph .checkbox-container{position:relative;width:36px;height:16px;border-radius:20px;background:var(--track-color);flex-shrink:0;cursor:pointer}.memgraph .checkbox-container.is-enabled{background:var(--interactive-accent)}.memgraph .checkbox-container:after{content:"";position:absolute;top:2px;left:2px;width:20px;height:12px;border-radius:12px;background:#fff;pointer-events:none}.memgraph .checkbox-container.is-enabled:after{left:14px}.memgraph .checkbox-container input{opacity:0;width:100%;height:100%;margin:0;cursor:pointer}',
      '.memgraph input[type=text],.memgraph input[type=search],.memgraph select{min-width:0;width:100%;height:30px;border:1px solid var(--menu-border-color);border-radius:5px;background:var(--field-background);color:var(--graph-text);padding:4px 8px;outline:none}.memgraph input::placeholder{color:var(--label-tertiary)}',
      '.memgraph .search-input-container{position:relative;width:100%}.memgraph .search-input-container input{border-radius:18px;padding-left:30px}.memgraph .search-input-container svg{position:absolute;left:9px;top:7px;width:16px;height:16px;color:var(--label-tertiary)}',
      '.memgraph .graph-color-group{display:flex;align-items:center;padding-bottom:6px;gap:0}.memgraph .graph-color-group input[type=color]{appearance:none;width:18px;height:18px;flex-shrink:0;border:0;padding:0;margin:0 2px 0 6px;background:none;cursor:pointer}.memgraph input[type=color]::-webkit-color-swatch-wrapper{padding:0}.memgraph input[type=color]::-webkit-color-swatch{border:0;border-radius:50%}',
      '.memgraph .graph-color-group .clickable-icon{padding:4px}.memgraph .graph-color-group .clickable-icon svg{width:14px;height:14px}.memgraph .graph-color-button-container{margin:6px 0 10px}.memgraph .mod-cta{border:0;border-radius:6px;background:var(--interactive-accent);color:#ffffff;padding:6px 12px;font-weight:600;cursor:pointer}.memgraph .graph-color-button-container .mod-cta{width:100%}',
      '.memgraph .mod-playback{justify-content:flex-end}.memgraph .graph-message{position:absolute;left:20px;right:20px;top:45%;text-align:center;color:var(--label-tertiary);pointer-events:none}.memgraph .graph-message.error{color:var(--error-color)}',
      '.memgraph .graph-count{position:absolute;left:12px;right:12px;bottom:10px;text-align:center;color:var(--label-tertiary);font-size:12px;pointer-events:none;font-variant-numeric:tabular-nums}',
    ].join('')

    // The panel's stylesheet: one injected <head> sheet, token-only so dark and
    // light need no branch, and one design system for the shell and every view
    // class (the views only supply markup). Radii stay <=16px — a 16px radius on
    // a 30px pill still renders a full capsule — shadows are the two token
    // levels, and no gradient is drawn. The marker comments let
    // test/panel-client.test.js scan exactly this string for literals.
    /* panel-css:start */
    const PANEL_CSS = [
      '.mem-panel{position:relative;display:flex;flex-direction:column;height:100%;min-height:240px;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.6;container-type:inline-size}',
      '.mem-panel::before{content:"";position:absolute;top:0;bottom:0;left:0;width:1px;background:var(--dsw-alias-border-l1);pointer-events:none}',
      '.mem-panel *{box-sizing:border-box;min-width:0}',
      '.mem-panel button,.mem-panel input,.mem-panel select{font:inherit;color:inherit}',
      '.mem-panel :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
      '.mem-panel .mem-display{font:var(--dsw-font-s-strong-14);letter-spacing:0}',
      // The top bar is the tab strip. `mem-tabbar` is the row, `mem-tabs` the
      // tablist inside it; the meta (freshness + refresh) sits at the tail so the
      // panel opens on its tabs instead of on a repeated project header.
      '.mem-panel .mem-tabbar{display:flex;flex:0 0 auto;align-items:flex-end;justify-content:space-between;gap:8px;min-width:0;padding:8px 14px 0;background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-tabbar-meta{display:flex;flex:none;align-items:center;gap:2px;padding-bottom:1px;min-height:28px}',
      '.mem-panel .mem-clock{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-refresh{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color 150ms ease,color 150ms ease}',
      '.mem-panel .mem-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-refresh svg{width:15px;height:15px}',
      // The language switch beside the clock, before refresh: the refresh button's
      // 28px square hit area, drawn as the familiar translate mark (a 文/A pair)
      // instead of a printed "EN"/"ZH" badge. A badge reads as the current state, not
      // as the action a click takes; the tooltip and aria-label still name the
      // language the click opens, so the control stays self-describing.
      '.mem-panel .mem-locale{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color 150ms ease,color 150ms ease}',
      '.mem-panel .mem-locale:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-locale svg{width:16px;height:16px}',
      '.mem-panel .mem-locale svg path{display:block}',
      '.mem-panel .mem-stamp{display:inline-flex;flex:none;align-items:center;gap:4px;min-height:19px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;font:var(--dsw-font-xxxs-strong-11);line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-stamp.is-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}',
      '.mem-panel .mem-stamp.is-warn{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)}',
      '.mem-panel .mem-stamp.is-err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}',
      // The tab strip is the Chrome form, sized up for this panel: separate leaves
      // with a 2px gap (the old folded-folder -8px overlap read cramped at every
      // width), 36px tall, 14px side padding and a 16px glyph. The 44px click target
      // is the leaf plus the strip's 8px top padding (`.mem-tab::after`, 8px above the
      // leaf). The active leaf keeps its bottom border erased and a -1px overhang so
      // it merges with the content surface below; the icon collapses under the 360px
      // container query instead of letting the leaves overflow.
      '.mem-panel .mem-tabs{display:flex;flex-wrap:nowrap;flex:0 1 auto;align-items:flex-end;gap:2px;min-width:0}',
      '.mem-panel .mem-tab{position:relative;display:flex;flex:0 1 auto;align-items:center;justify-content:center;gap:6px;height:36px;min-width:0;max-width:180px;margin-bottom:-1px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-bottom-color:transparent;border-radius:10px 10px 0 0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-strong-12);line-height:1;white-space:nowrap;cursor:pointer;z-index:0;transition:background-color 150ms ease,color 150ms ease}',
      '.mem-panel .mem-tab::after{content:"";position:absolute;left:0;right:0;top:-8px;bottom:0}',
      '.mem-panel .mem-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-tab[aria-selected="true"]{z-index:2;background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l1);border-bottom-color:var(--dsw-alias-bg-base);box-shadow:var(--dsw-shadow-lv1);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-tab-icon{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:16px;height:16px}',
      '.mem-panel .mem-tab-icon svg{width:16px;height:16px}',
      '.mem-panel .mem-tab-label{overflow:hidden;text-overflow:ellipsis}',
      // The body's top inset is 8px. The search row now spends 16px above the field
      // and 8px below it, so 8px below plus this 8px inset matches the 16px above and
      // the field sits centred in the gap (users asked for 16-20px between the field
      // and the first content). The horizontal 14px is load-bearing — the 320px
      // floor's content box (292px) and the heat-map cell arithmetic are measured
      // from it — and the 32px bottom keeps the last chart clear of the scroll edge.
      '.mem-panel .mem-view{flex:1;overflow:auto;padding:8px 14px 32px;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent}',
      '.mem-panel .mem-view::-webkit-scrollbar{width:8px;height:8px}',
      '.mem-panel .mem-view::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:16px}',
      '.mem-panel .mem-view::-webkit-scrollbar-track{background:transparent}',
      '.mem-panel .mem-ledger{display:flex;flex-direction:column}',
      '.mem-panel .mem-ledger>*{animation:mem-enter 160ms cubic-bezier(.2,.7,.3,1) both}',
      '.mem-panel .mem-ledger>:nth-child(2){animation-delay:20ms}.mem-panel .mem-ledger>:nth-child(3){animation-delay:40ms}.mem-panel .mem-ledger>:nth-child(4){animation-delay:60ms}.mem-panel .mem-ledger>:nth-child(5){animation-delay:80ms}',
      '@keyframes mem-enter{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}',
      '@media (prefers-reduced-motion:reduce){.mem-panel .mem-ledger>*{animation:none}.mem-panel .mem-tab,.mem-panel .mem-refresh,.mem-panel .mem-locale,.mem-panel .mem-btn,.mem-panel .mem-action,.mem-panel .mem-search-submit,.mem-panel .mem-filter-option,.mem-panel .mem-review-open{transition:none}}',
      '.mem-panel .mem-viewhead{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 8px;padding:2px 0 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-viewhead-title{margin:0;font:var(--dsw-font-s-strong-14);line-height:1.3;letter-spacing:0;white-space:nowrap}',
      '.mem-panel .mem-viewhead-meta{margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
      '.mem-panel .mem-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px}',
      '.mem-panel .mem-action{display:inline-flex;align-items:center;min-height:32px;flex:none;padding:0 2px;border:0;background:none;color:var(--dsw-alias-state-business-primary);font:var(--dsw-font-xxxs-strong-11);line-height:1.5;cursor:pointer;white-space:nowrap;transition:color 150ms ease}',
      '.mem-panel .mem-action:hover{color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-action:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-btn{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1;cursor:pointer;transition:background-color 150ms ease}',
      '.mem-panel .mem-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.mem-panel .mem-btn:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-btn-primary:hover{background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-btn-quiet{border-color:transparent;background:none;padding:0 4px;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-label{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-meta{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-notice{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-notice.is-stale{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-notice.is-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-notice.is-empty{justify-content:center;padding:18px 0;border:0;background:none}',
      '.mem-panel .mem-status{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-status.is-error{border-top-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-status.is-idle{color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-empty{padding:18px 0;text-align:center;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-skeleton{display:flex;flex-direction:column;gap:8px;padding-top:14px;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-skeleton span{height:10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-skeleton span:first-child{height:auto;background:none}',
      '.mem-panel .mem-more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px}',
      '.mem-panel .mem-action-status{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-action-status.is-error{color:var(--dsw-alias-state-error-primary)}',
      // The per-mutation outcome line: a success is drawn in the section that owns the
      // action (hot/digest/queue), not only in the page-top notice — the top of a long
      // 健康 page is off-screen while the reader stands at the card (the reported
      // "看不到痕迹"). Errors may still use the top notice; this line can carry either.
      '.mem-panel .mem-action-result{margin:0;padding-top:8px;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-action-result.is-error{color:var(--dsw-alias-state-error-primary)}',
      // Whether the hot file has crossed its trigger line: compact is a deliberate no-op
      // below it, so the reader is told before clicking, in the action's own row.
      '.mem-panel .mem-hot-state{font:var(--dsw-font-xxxs-11);line-height:1.6;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-hot-state.is-ok{color:var(--dsw-alias-state-success-primary)}',
      '.mem-panel .mem-hot-state.is-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-kpiline{display:flex;justify-content:space-evenly;margin-top:14px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}',
      // The KPI band's 14px top margin is the STANDALONE separation from a view head
      // or project card. The shell mounts 概览 with `onMeta`, which suppresses both
      // (the tab already names the page), so the band is the first thing the body
      // paints — and the 14px then doubles the body inset. One owner for that inset is
      // enough: the search row's 10px plus the body's 8px is the 18px every view spends
      // between the search field and its first content. Zero the margin only for a
      // ledger's first block; standalone keeps 14px because its view head precedes the
      // blocks, so the first `.mem-block` is not a `:first-child`.
      '.mem-panel .mem-view>.mem-ledger>.mem-block:first-child>.mem-kpiline{margin-top:0}',
      // Each cell is sized by its own reading and the band spreads the cells across its
      // width with equal whitespace. Equal quarters were the earlier shape, and inside a
      // fixed 140.75px quarter each reading still centred — but the readings are not
      // equally wide: the sparkline makes the first cell 120px while "0 个" leaves the
      // last one 29px. The strip's ink then measured 25px of space on the left against
      // 69px on the right at a 593px panel, so the whole row read as shifted left
      // (reported as "左右两边的空隙还是不一致"). space-evenly sizes each cell to its
      // content and divides the remainder equally, so both outer margins and every gap
      // between cells measure the same. Cost: the cells are no longer equal quarters, so
      // their 1px dividers would sit at uneven positions — the wide layout drops them
      // and lets that whitespace group the cells.
      '.mem-panel .mem-kpi{display:flex;flex:0 0 auto;flex-direction:column;align-items:center;gap:3px;padding:10px 10px 12px}',
      '.mem-panel .mem-kpi-label{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-kpi-line{display:flex;align-items:baseline;gap:3px;min-width:0}',
      // The sparkline is its own row under the value: inline in the value's line it
      // either overlapped the digits or was squeezed to a hairline, because that line
      // already holds a 26px number plus its unit. It names its 120px width outright:
      // the cell is content-sized now, so a percentage has no fixed box to resolve
      // against, and letting it fill the cell would grow the cell itself. The max-width
      // only gives way when a folded cell is narrower than the shape.
      '.mem-panel .mem-kpi-spark{display:block;width:120px;max-width:100%;height:14px;margin-top:5px;color:var(--dsw-alias-state-business-primary);opacity:.9}',
      '.mem-panel .mem-kpi-value{font-size:26px;font-weight:600;line-height:1;letter-spacing:0;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-kpi-unit{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-summary{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-summary-item{display:flex;flex-direction:column;gap:2px;justify-content:center;min-height:44px;padding:10px 12px;border:0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);text-align:left}',
      '.mem-panel .mem-summary-value{font:var(--dsw-font-xxs-strong-12);line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-summary-value.is-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-summary-value.is-err{color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-section{margin-top:0}',
      // The view body stacks one block per chart, and `mem-block` is that stacking
      // slot. The rhythm lives on the slot, not on the section: an earlier version put
      // `margin-top` on the section and then zeroed it for the first child of every
      // block, which — since each block holds exactly one section — removed the gap
      // between every pair of blocks and left the charts sitting on each other's
      // shoulders. A flex column with a gap cannot collapse its margins at all, so
      // the spacing is one number here instead of a margin that may or may not apply.
      '.mem-panel .mem-block{display:block;margin-top:24px}',
      '.mem-panel .mem-block:first-child{margin-top:0}',
      // A section head is a title and a reading on one line, and at 320px they cannot
      // both have it: the flex row kept both children at `flex-shrink:1` with
      // `white-space:normal`, so "活动热度" wrapped to "活动热/度" and the meta wrapped
      // too (measured with the Range API at 280/300/320 — two line boxes each, one
      // from 340 up). The fix is to let the ROW wrap instead of the words: the title
      // never breaks inside itself, and when both do not fit the reading drops to its
      // own line, right-aligned so it still reads as the head's tail. The view head
      // is the same shape and gets the same rule (健康's viewhead carries a long meta).
      '.mem-panel .mem-section-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 8px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-section-head h2{margin:0;font:var(--dsw-font-xxs-strong-12);line-height:1.5;letter-spacing:0;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mem-panel .mem-section-meta{margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-comp{display:flex;flex-direction:column;gap:10px;padding-top:12px}',
      '.mem-panel .mem-bar-track{display:flex;height:8px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-bar-fill{display:block;height:100%;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-bar-fill+.mem-bar-fill{border-left:1px solid var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-comp-legend{display:flex;flex-direction:column}',
      '.mem-panel .mem-comp-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto 34px;align-items:center;gap:8px;min-height:28px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-comp-row:last-child{border-bottom:0}',
      '.mem-panel .mem-comp-dot{width:8px;height:8px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-comp-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);line-height:1.5}',
      '.mem-panel .mem-comp-value{text-align:right;font:var(--dsw-font-xxs-12);line-height:1.5;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-comp-pct{text-align:right;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      // 最近变化 is GitHub's contribution-activity rail: one continuous hairline through
      // a 12px node column, filled accent nodes ringed in the page background, and each
      // day's items as 6px dots under its date. The rail is one pseudo-element per group
      // spanning top:0..bottom:0, so consecutive groups join without a seam; the first
      // group starts it at its node instead of above it.
      '.mem-panel .mem-timeline{list-style:none;margin:0;padding:0}',
      '.mem-panel .mem-timeline-group{position:relative;display:grid;grid-template-columns:12px minmax(0,1fr);gap:10px;padding-top:10px}',
      '.mem-panel .mem-timeline-group:first-child{padding-top:14px}',
      // The border-l1 token resolves to only ~4% alpha on the host's light theme and
      // measured nearly invisible in the round-4 capture. A 22% label-secondary mix is
      // still token-only and reads as one continuous hairline on both themes, which is
      // what GitHub's rail looks like.
      '.mem-panel .mem-timeline-group::before{content:"";position:absolute;left:5px;top:0;bottom:0;width:1px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}',
      '.mem-panel .mem-timeline-group:first-child::before{top:6px}',
      '.mem-panel .mem-timeline-node{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;width:12px;height:12px;margin-top:2px;border:2px solid var(--dsw-alias-bg-base);border-radius:16px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-timeline-node svg{width:8px;height:8px}',
      '.mem-panel .mem-timeline-body{min-width:0;padding-bottom:10px}',
      '.mem-panel .mem-timeline-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}',
      '.mem-panel .mem-timeline-date{font:var(--dsw-font-xxs-strong-12);line-height:1.5;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-timeline-count{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-timeline-items{list-style:none;margin:2px 0 0;padding:0}',
      '.mem-panel .mem-timeline-item{display:grid;grid-template-columns:6px minmax(0,1fr);align-items:start;gap:8px;padding:4px 0}',
      '.mem-panel .mem-timeline-dot{width:6px;height:6px;margin-top:6px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-timeline-main{min-width:0}',
      '.mem-panel .mem-timeline-title{display:block;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-timeline-meta{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}',
      // The sample hint under a busy day's count: quiet by design (the count is the
      // reading), token-only, and one line so it never competes with the items.
      '.mem-panel .mem-timeline-more{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      // The persistent search box is shell chrome, not a view: it sits between the
      // masthead and the tab strip so it stays visible on every page, and the
      // shell owns its state (design §3.1). One 40px rounded field, icon at the
      // leading edge, clear button at the trailing edge, submit to enter search.
      // The layout rule is shared with the results view it replaces; only the
      // direct child of the panel gets the shell's own placement, so a view that
      // still renders its own bar is not double-padded while Task 4 catches up.
      // Focus is ONE indicator on the rounded field. The input must paint none:
      // the panel-wide :focus-visible rule used to ring the square input at 2px
      // offset inside the pill, which is the measured double-ring defect.
      '.mem-panel .mem-searchbar{display:flex;align-items:center;gap:8px}',
      '.mem-panel > .mem-searchbar{flex:0 0 auto;padding:16px 14px 8px}',
      '.mem-panel .mem-search-field{display:flex;flex:1;align-items:center;gap:8px;height:40px;min-width:0;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:text}',
      '.mem-panel .mem-search-field:focus-within{border-color:var(--dsw-alias-state-business-primary);outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}',
      '.mem-panel .mem-search-icon{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-search-icon svg{width:16px;height:16px}',
      '.mem-panel .mem-search-input{flex:1;height:100%;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);line-height:1.6}',
      '.mem-panel .mem-search-input:focus-visible{outline:none}',
      '.mem-panel .mem-search-input::placeholder{color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-search-input::-webkit-search-cancel-button{-webkit-appearance:none;display:none}',
      '.mem-panel .mem-search-clear{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:16px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.mem-panel .mem-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-search-clear svg{width:13px;height:13px}',
      '.mem-panel .mem-search-submit{display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 14px;border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base);font:var(--dsw-font-xxs-strong-12);line-height:1;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease,color 150ms ease}',
      '.mem-panel .mem-search-submit:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-filter{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:baseline;gap:8px;padding-top:12px}',
      '.mem-panel .mem-filter-label{font:var(--dsw-font-xxxs-strong-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-filter-options{display:flex;flex-wrap:wrap;gap:8px}',
      '.mem-panel .mem-filter-option{display:inline-flex;align-items:center;min-height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-strong-11);line-height:1;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease,color 150ms ease,border-color 150ms ease}',
      '.mem-panel .mem-filter-option:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-filter-option[aria-pressed="true"]{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-results{list-style:none;margin:0;padding:0}',
      '.mem-panel .mem-result{display:flex;flex-direction:column;gap:2px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-result:last-child{border-bottom:0}',
      '.mem-panel .mem-result-main{overflow:hidden}',
      '.mem-panel .mem-result-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}',
      '.mem-panel .mem-result-title{flex:1;font:var(--dsw-font-xxs-strong-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-result-path{display:block;margin-top:1px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-snippet{margin:4px 0 0;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.mem-panel .mem-snippet mark{padding:0 1px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent);color:inherit}',
      '.mem-panel .mem-chips{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}',
      '.mem-panel .mem-chip{display:inline-flex;align-items:center;min-height:18px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-facts{display:grid;grid-template-columns:auto minmax(0,1fr);margin:10px 0 0}',
      '.mem-panel .mem-facts dt{padding:6px 8px 6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-facts dd{margin:0;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.5;font-variant-numeric:tabular-nums;word-break:break-word}',
      '.mem-panel .mem-rows{list-style:none;margin:0;padding:0}',
      '.mem-panel .mem-row{display:flex;align-items:baseline;gap:8px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}',
      '.mem-panel .mem-row:last-child{border-bottom:0}',
      '.mem-panel .mem-row-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-row-time{flex:0 0 auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-meter{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 8px;padding:10px 0}',
      '.mem-panel .mem-meter-head{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-meter-track{grid-column:1/-1;display:block;height:6px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-meter-fill{display:block;height:100%;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-meter-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-digest{padding-top:2px}',
      '.mem-panel .mem-events{list-style:none;margin:0;padding:0}',
      '.mem-panel .mem-event{display:grid;grid-template-columns:10px minmax(0,1fr);align-items:baseline;gap:8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}',
      '.mem-panel .mem-event:last-child{border-bottom:0}',
      '.mem-panel .mem-event-dot{width:8px;height:8px;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-sheet{position:absolute;inset:0;z-index:20;display:flex;align-items:flex-end}',
      '.mem-panel .mem-sheet-scrim{position:absolute;inset:0;background:color-mix(in srgb,var(--dsw-alias-bg-base) 60%,transparent)}',
      '.mem-panel .mem-sheet-panel{position:relative;width:100%;max-height:86%;overflow:auto;padding:18px;background:var(--dsw-alias-bg-overlay);border-top:1px solid var(--dsw-alias-border-l1);border-radius:16px 16px 0 0;box-shadow:var(--dsw-shadow-lv3)}',
      '.mem-panel .mem-sheet-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-sheet-title{margin:0;font:var(--dsw-font-s-strong-14);line-height:1.3;letter-spacing:0}',
      '.mem-panel .mem-sheet-body{padding-top:6px}',
      '.mem-panel .mem-sheet-fact{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-fact-value{font-variant-numeric:tabular-nums;word-break:break-word}',
      '.mem-panel .mem-sheet-effects{margin:10px 0 0;padding-left:16px;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-sheet-warning{margin:10px 0 0;color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-sheet-error{margin:10px 0 0;color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-sheet-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:16px}',
      '.mem-panel .mem-sheet-confirm{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 16px;border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base);font:var(--dsw-font-xxs-strong-12);cursor:pointer}',
      '.mem-panel .mem-sheet-confirm:disabled{opacity:.55;cursor:default}',
      '.mem-panel .mem-sheet-cancel{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);cursor:pointer}',
      '.mem-panel .mem-sheet-cancel:disabled{opacity:.55;cursor:default}',
      // 待审阅: the curation review card. Rows are a reading list with affordances,
      // not a toolbar — a kind chip, one clipped reason line, the bounded source
      // paths and the row's age, with the decision links alone on their own line.
      // Review-only findings sit under a sub-heading and carry one 忽略 control
      // (a rejection that writes no note), so the apply control cannot be drawn for
      // evidence. The card is the only place where a click can decide a note.
      '.mem-panel .mem-review{list-style:none;margin:0;padding:0}',
      '.mem-panel .mem-review-row{display:flex;flex-direction:column;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-review-row:last-child{border-bottom:0}',
      // The row reading is the way into the sheet, so it is one full-width button with
      // a button reset: no chrome, inherited type and colour, text aligned to the row's
      // start. The hover fill and focus ring never change geometry (no padding/border
      // delta), so a row does not jump when the pointer or keyboard lands on it.
      '.mem-panel .mem-review-open{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;width:100%;margin:0;padding:0;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:start;cursor:pointer;transition:background-color 150ms ease}',
      '.mem-panel .mem-review-open.is-static{cursor:default}',
      '.mem-panel button.mem-review-open:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.mem-panel .mem-review-open:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
      '.mem-panel .mem-review-kind{display:inline-flex;flex:none;align-items:center;min-height:18px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mem-panel .mem-review-reason{flex:1 1 100%;margin:0;font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mem-panel .mem-review-paths{flex:1 1 100%;margin:0;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-review-age{flex:0 0 auto;margin-left:auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-review-actions{display:flex;flex:1 1 100%;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px}',
      '.mem-panel .mem-review-subhead{margin:14px 0 0;font:var(--dsw-font-xxxs-strong-11);line-height:1.5;letter-spacing:0;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-review-auto{margin:10px 0 0;font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-review-recent{list-style:none;margin:6px 0 0;padding:0}',
      '.mem-panel .mem-review-recent-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxs-12);line-height:1.6}',
      '.mem-panel .mem-review-recent-row:last-child{border-bottom:0}',
      '.mem-panel .mem-review-state{flex:0 0 auto;font:var(--dsw-font-xxxs-strong-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-review-by{flex:1 1 auto;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      // The sheet's rendered body. It is bounded and scrolls in its own box so a long
      // candidate cannot push the warning or the confirm/cancel buttons out of the
      // sheet; the sheet panel itself keeps its own scroll. Every mark below is a
      // host token read through the same design system as the rest of the panel.
      '.mem-panel .mem-sheet-markdown{max-height:280px;margin-top:10px;padding:10px 12px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);scrollbar-width:thin}',
      '.mem-panel .mem-md{margin:0;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.6;overflow-wrap:break-word}',
      '.mem-panel .mem-md>*:first-child{margin-top:0}',
      '.mem-panel .mem-md-h{margin:12px 0 5px;font:var(--dsw-font-xxs-strong-12);line-height:1.4;letter-spacing:0;color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-md-h.is-h1,.mem-panel .mem-md-h.is-h2{font:var(--dsw-font-s-strong-14)}',
      '.mem-panel .mem-md-h.is-h3,.mem-panel .mem-md-h.is-h4{font:var(--dsw-font-xxs-strong-12)}',
      '.mem-panel .mem-md-h.is-h5,.mem-panel .mem-md-h.is-h6{font:var(--dsw-font-xxxs-strong-11)}',
      '.mem-panel .mem-md-p{margin:8px 0 0}',
      '.mem-panel .mem-md-list{margin:8px 0 0;padding-left:18px}',
      '.mem-panel .mem-md-list .mem-md-list{margin:2px 0 0}',
      '.mem-panel .mem-md-item{margin:2px 0 0;line-height:1.6}',
      '.mem-panel .mem-md-quote{margin:8px 0 0;padding:0 0 0 10px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-md-hr{margin:12px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-md-code{margin:8px 0 0;padding:8px 10px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxxs-11);line-height:1.6;white-space:pre;scrollbar-width:thin}',
      '.mem-panel .mem-md-code code{font:inherit}',
      '.mem-panel .mem-md-inline-code{padding:0 4px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxxs-11)}',
      '.mem-panel .mem-md-link{color:var(--dsw-alias-link);text-decoration:underline;text-underline-offset:2px}',
      '.mem-panel .mem-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      // The five 概览 charts. Everything is token colour and `color-mix`: a chart
      // tint is a percentage of a host token, never a hex literal, so the panel
      // follows the user's theme instead of carrying its own palette.
      // The heat map is GitHub's contribution graph in this panel's blue ramp: a FIXED
      // 10px-cell calendar on a 2px gap. Cells no longer scale with the panel — that was
      // the round-3 defect, where a narrow panel shrank them into stripes — so a panel
      // narrower than the calendar scrolls it inside .mem-heat-scroll and the page body
      // never gains a horizontal scrollbar. The view asks the route for 371 days once
      // and never refetches on resize; the canvas width is computed inline from that.
      '.mem-panel .mem-heat{position:relative;display:flex;flex-direction:column;gap:8px;padding-top:14px}',
      '.mem-panel .mem-heat-scroll{overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent}',
      '.mem-panel .mem-heat-scroll::-webkit-scrollbar{height:8px}',
      '.mem-panel .mem-heat-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:16px}',
      '.mem-panel .mem-heat-scroll::-webkit-scrollbar-track{background:transparent}',
      // The canvas is as wide as the whole calendar; the computed inline width is the
      // only pixel constant involved. The months row is inset by the weekday gutter so a
      // label sits over its own column. A panel WIDER than the fixed calendar centres
      // the canvas: the auto inline margins split the leftover space, where a
      // left-aligned calendar read as a chart pinned to one edge of a mostly empty row
      // (the 2026-11-01 defect). A panel narrower than the calendar resolves those
      // margins to zero, so the pinned-right scroll starts where it always did.
      '.mem-panel .mem-heat-canvas{position:relative;margin-inline:auto}',
      '.mem-panel .mem-heat-months{position:relative;height:14px;margin-left:14px;overflow:hidden}',
      // GitHub's spacing rule: the first column's month, then every month change at
      // least three columns after the previous LABEL. The column offset is inline.
      '.mem-panel .mem-heat-month{position:absolute;top:0;font:var(--dsw-font-xxxs-11);line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mem-panel .mem-heat-frame{display:grid;grid-template-columns:14px auto}',
      // The weekday gutter sticks to the left edge while the calendar scrolls: after a
      // scroll to the current week it is the only thing that says which row is which,
      // and it paints the page background so cells slide underneath it.
      '.mem-panel .mem-heat-weekdays{position:sticky;left:0;display:grid;grid-template-rows:repeat(7,10px);gap:2px;padding-right:4px;background:var(--dsw-alias-bg-base);z-index:1}',
      // The months row sits one row above the grid, so a label scrolled left of the
      // gutter survived above the weekday mask and appeared to belong to it. Paint
      // the same background one row upwards: the mask now ends where the calendar
      // scroll box does, and a month label only shows to the right of the gutter.
      '.mem-panel .mem-heat-weekdays::before{content:"";position:absolute;left:0;right:0;top:-14px;height:14px;background:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-heat-weekday{font:var(--dsw-font-xxxs-11);line-height:10px;color:var(--dsw-alias-label-secondary);text-align:right}',
      '.mem-panel .mem-heat-grid{display:grid;grid-template-rows:repeat(7,10px);grid-auto-flow:column;grid-auto-columns:10px;gap:2px}',
      '.mem-panel .mem-heat-cell{display:block;width:10px;height:10px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 16%,transparent)}',
      '.mem-panel .mem-heat-cell.is-void{background:transparent}',
      '.mem-panel .mem-heat-cell.is-l1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent)}',
      '.mem-panel .mem-heat-cell.is-l2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,transparent)}',
      '.mem-panel .mem-heat-cell.is-l3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,transparent)}',
      '.mem-panel .mem-heat-cell.is-l4{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 92%,transparent)}',
      // The hover tooltip is the only tooltip on the calendar (the native title was
      // dropped); the view positions it above the hovered cell, clamped to the box.
      '.mem-panel .mem-heat-tip{position:absolute;z-index:2;transform:translate(-50%,-100%);padding:4px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-shadow-lv1);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxxs-11);line-height:1.5;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums}',
      // Legend row at the bottom: the hint on the left explains the tooltip; the
      // 少..多 ramp stays right-aligned.
      '.mem-panel .mem-heat-legend{display:flex;align-items:center;justify-content:flex-end;gap:4px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);line-height:1.6}',
      '.mem-panel .mem-heat-hint{margin-right:auto}',
      '.mem-panel .mem-heat-legend-label{margin:0 2px}',
      '.mem-panel .mem-heat-swatch{display:block;width:10px;height:10px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 16%,transparent)}',
      '.mem-panel .mem-heat-swatch.is-l1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent)}',
      '.mem-panel .mem-heat-swatch.is-l2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,transparent)}',
      '.mem-panel .mem-heat-swatch.is-l3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,transparent)}',
      '.mem-panel .mem-heat-swatch.is-l4{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 92%,transparent)}',
      '.mem-panel .mem-flow{display:flex;flex-direction:column;gap:10px;padding-top:14px}',
      '.mem-panel .mem-flow-svg{display:block;width:100%;height:80px}',
      '.mem-panel .mem-flow-created{fill:color-mix(in srgb,var(--dsw-alias-state-success-primary) 70%,transparent)}',
      '.mem-panel .mem-flow-updated{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent)}',
      '.mem-panel .mem-flow-zero{stroke:var(--dsw-alias-border-l2);stroke-width:1;stroke-dasharray:2 2}',
      '.mem-panel .mem-flow-legend{display:flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);line-height:1.6}',
      '.mem-panel .mem-flow-swatch{display:block;width:8px;height:8px;border-radius:2px}',
      '.mem-panel .mem-flow-swatch.is-created{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 70%,transparent)}',
      '.mem-panel .mem-flow-swatch.is-updated{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent)}',
      '.mem-panel .mem-flow-legend-label{margin-right:8px}',
      '.mem-panel .mem-chart-empty{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:1.6}',
      // 标签频率 is a squarified treemap: area is the occurrence count, so "which tags
      // dominate" is a glance instead of a scroll. The ranked bars this replaces
      // spent eight 22px rows on the same eight tags every render and hid the long
      // tail entirely; 292 x 148 shows 24 tags with their counts, and the smallest
      // tiles keep only the number (their name rides the native title and the
      // mem-sr list). Position/size are percentages set inline by the layout, so the
      // map scales with the panel while one layout unit stays one percent.
      // Colour is rank identity only, never a reading: the count is printed on
      // every tile, which is the rule the other charts follow.
      '.mem-panel .mem-treemap{position:relative;height:148px;min-height:148px;margin-top:12px;overflow:hidden;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-treemap-tile{position:absolute;display:flex;flex-direction:column;justify-content:flex-end;gap:1px;padding:4px 5px;overflow:hidden;border:1px solid var(--dsw-alias-bg-base);border-radius:4px;color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-treemap-tile.is-minor{justify-content:center;align-items:center;padding:0}',
      '.mem-panel .mem-treemap-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxxs-strong-11);line-height:1.35}',
      '.mem-panel .mem-treemap-value{font:var(--dsw-font-xxxs-11);line-height:1.35;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-treemap-tile.is-rank0{background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-treemap-tile.is-rank1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 78%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-treemap-tile.is-rank2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 60%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-treemap-tile.is-rank3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-treemap-tile.is-rank4{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 26%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-treemap-tile.is-rank5{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,var(--dsw-alias-bg-layer-2))}',
      '.mem-panel .mem-treemap-tile.is-rank0 .mem-treemap-value{color:var(--dsw-alias-bg-base);opacity:.82}',
      // 健康 is the page where the user asks "is anything wrong?" — so it is gauges and
      // shared bars, not a ledger of `<dl>` rows. Every mark below is a length channel
      // with the number printed beside it; hue never carries a reading on its own.
      //
      // The gauge band is the 概览 KPI band's grammar applied to states: one row of
      // four cells, each a label, a value and a track whose fill repeats the ratio.
      '.mem-panel .mem-gauges{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-gauge{display:flex;flex-direction:column;gap:3px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1)}',
      '.mem-panel .mem-gauge-label{font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-gauge-value{font:var(--dsw-font-xxs-strong-12);line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-gauge-track{display:block;height:4px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-gauge-fill{display:block;height:100%;border-radius:16px;background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-gauge-fill.is-ok{background:var(--dsw-alias-state-success-primary)}',
      '.mem-panel .mem-gauge-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-gauge-fill.is-err{background:var(--dsw-alias-state-error-primary)}',
      // The figure grid replaces the six-row definition list the 索引 card printed:
      // one row of cells instead of six text lines, the digit above its key.
      //
      // The column count is declared per grid instead of fixed at three. A three-column
      // grid rounds up to a whole row, and the cells it never fills show the container's
      // own background — the 热层 card (two cells) printed one solid grey block and the
      // 摘要 card (four cells) printed two. figures() names how many cells it has, so a
      // short card fills its row; six or more keep three-column rows, which stack evenly
      // (six = two full rows).
      '.mem-panel .mem-figures{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;margin-top:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-figures[data-columns="1"]{grid-template-columns:minmax(0,1fr)}',
      '.mem-panel .mem-figures[data-columns="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.mem-panel .mem-figures[data-columns="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}',
      // A cell reads as a centred reading like a KPI cell, not as a left-aligned table
      // row: the digit and its key share the cell's centre line.
      '.mem-panel .mem-figure{display:flex;flex-direction:column;align-items:center;gap:1px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);text-align:center}',
      '.mem-panel .mem-figure-value{font:var(--dsw-font-xxs-strong-12);line-height:1.4;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.mem-panel .mem-figure-value.is-ok{color:var(--dsw-alias-state-success-primary)}',
      '.mem-panel .mem-figure-value.is-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mem-panel .mem-figure-value.is-err{color:var(--dsw-alias-state-error-primary)}',
      '.mem-panel .mem-figure-key{font:var(--dsw-font-xxxs-11);line-height:1.4;color:var(--dsw-alias-label-secondary)}',
      // A stack bar says how a handful of counts divide one whole (queue states, hot
      // zones): segments share a single track and the legend prints each count.
      '.mem-panel .mem-stackbar{display:flex;flex-direction:column;gap:8px;margin-top:10px}',
      '.mem-panel .mem-stackbar-track{display:flex;height:8px;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-layer-2)}',
      '.mem-panel .mem-stackbar-seg{display:block;height:100%}',
      '.mem-panel .mem-stackbar-seg+.mem-stackbar-seg{border-left:1px solid var(--dsw-alias-bg-base)}',
      '.mem-panel .mem-stackbar-legend{display:flex;flex-direction:column;gap:4px}',
      '.mem-panel .mem-stackbar-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:baseline;gap:8px;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-stackbar-seg.is-seg0{background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-stackbar-seg.is-seg1{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}',
      '.mem-panel .mem-stackbar-seg.is-seg2{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 70%,transparent)}',
      '.mem-panel .mem-stackbar-seg.is-seg3{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 70%,transparent)}',
      // Named-count bars: compared against the largest row, not against the total,
      // because these rows are answers to "which one" rather than shares of one.
      '.mem-panel .mem-bars{display:flex;flex-direction:column;gap:6px;margin-top:10px}',
      '.mem-panel .mem-bar-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:8px}',
      '.mem-panel .mem-bar-name{min-width:44px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-bar-track{display:block;height:4px;overflow:hidden;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent)}',
      '.mem-panel .mem-bar-value{min-width:20px;text-align:right;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-bar-fill.is-seg0{background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-bar-fill.is-seg1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-bar-fill.is-seg2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-bar-fill.is-seg3{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}',
      '.mem-panel .mem-bar-fill.is-seg4{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent)}',
      '.mem-panel .mem-bar-fill.is-seg5{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}',
      '.mem-panel .mem-comp-dot.is-seg0{background:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-comp-dot.is-seg1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-comp-dot.is-seg2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-comp-dot.is-seg3{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}',
      '.mem-panel .mem-comp-dot.is-seg4{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent)}',
      '.mem-panel .mem-comp-dot.is-seg5{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}',
      '.mem-panel .mem-comp-status{display:flex;align-items:baseline;gap:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.mem-panel .mem-comp-status-label{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.mem-panel .mem-comp-status-value{font:var(--dsw-font-xxxs-11);line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      // 构成: a type->status Sankey. Links are filled closed bands, never strokes, so
      // a band's thickness is its joint count on the same scale as the node heights it
      // connects (numbers = geometry). The 6-tint palette is the chart palette the other
      // 概览 charts already use; flat fills only, and no new host token.
      // The chart's coordinate width is the measured block width (the viewBox is set
      // from it), so it fills a wide panel while its 11px type stays 1:1; the fixed
      // 200px height is the vertical coordinate space, not a cap on the width.
      '.mem-panel .mem-sankey{display:block;width:100%}',
      '.mem-panel .mem-sankey-svg{display:block;width:100%;height:200px}',
      // Below the 320px floor the measured drawing is wider than the panel, so it
      // scrolls inside this own box — never by squeezing the 11px type, and never by
      // widening the page (which would give the panel two horizontal scrollbars).
      '.mem-panel .mem-sankey-scroll{overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent) transparent;padding-bottom:2px}',
      '.mem-panel .mem-sankey-scroll::-webkit-scrollbar{width:8px;height:8px}',
      '.mem-panel .mem-sankey-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-radius:4px}',
      '.mem-panel .mem-sankey-scroll::-webkit-scrollbar-track{background:transparent}',
      '.mem-panel .mem-sankey-canvas{display:block}',
      '.mem-panel .mem-sankey-node{fill:var(--dsw-alias-label-dimmed)}',
      // 72%, not 55: the 55% neutral is the type palette's `is-seg3` tint, and a status
      // column that shares a type's fill reads as another type instead of the other end
      // of the flow.
      '.mem-panel .mem-sankey-node.is-status{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 72%,transparent)}',
      '.mem-panel .mem-sankey-node.is-seg0{fill:var(--dsw-alias-state-business-primary)}',
      '.mem-panel .mem-sankey-node.is-seg1{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-sankey-node.is-seg2{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base))}',
      '.mem-panel .mem-sankey-node.is-seg3{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent)}',
      '.mem-panel .mem-sankey-node.is-seg4{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent)}',
      '.mem-panel .mem-sankey-node.is-seg5{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent)}',
      '.mem-panel .mem-sankey-node.is-seg6{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 55%,transparent)}',
      '.mem-panel .mem-sankey-node.is-seg7{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent)}',
      '.mem-panel .mem-sankey-link{fill:var(--dsw-alias-label-secondary);fill-opacity:.32}',
      '.mem-panel .mem-sankey-link.is-seg0{fill:var(--dsw-alias-state-business-primary);fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg1{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-bg-base));fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg2{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-bg-base));fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg3{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 55%,transparent);fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg4{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 38%,transparent);fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg5{fill:color-mix(in srgb,var(--dsw-alias-label-secondary) 22%,transparent);fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg6{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 55%,transparent);fill-opacity:.34}',
      '.mem-panel .mem-sankey-link.is-seg7{fill:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);fill-opacity:.34}',
      '.mem-panel .mem-sankey-leader{stroke:var(--dsw-alias-border-l2);stroke-width:1;fill:none}',
      '.mem-panel .mem-sankey-label{font:var(--dsw-font-xxxs-11);fill:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.mem-panel .mem-sankey-value{font:var(--dsw-font-xxxs-strong-11);fill:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      // Two separate steps, each measured.
      //
      // The tab strip's step was `max-width:359px` once, and it folded BOTH the glyph
      // and the KPI band at once. Measured: at 359 the glyph is hidden and three 24px
      // labels fit; at 360 the glyph comes back and eats 22px while the leaves gain only
      // 6px, so 360 was WORSE than 359 (labels 19/24 at 360 against 24/24 at 359) — a
      // 40-width band, 281-307px and 360-374px, truncated everywhere.
      //
      // The two properties are separate steps because they cost different things.
      // Dropping the glyph is cheap and wins 22px, so it starts early (374px) with the
      // leaves' tighter padding and gap: that alone clears truncation through 280-374
      // (verified pixel by pixel over 280-480).
      //
      // Folding the KPI band into 2x2 spends a whole extra row, so it waits for as long
      // as four across actually fits. The cells are content-sized now, so the four
      // readings plus their 10px insets need 385px in Chinese and 439px in English;
      // with five equal gaps between them a 560px band (529px inside the border) still
      // leaves 28.9px and 18.3px of whitespace — comfortable — while the 446px panel
      // that prompted the earlier fold leaves none at all. The fold starts just below
      // that, at 559px, and restores equal quarters (and their dividers) for the two
      // cells per row it prints.
      '@container (max-width:374px){.mem-panel .mem-tab-icon{display:none}.mem-panel .mem-tab{padding:0 8px;gap:4px}.mem-panel .mem-tabs{gap:1px}}',
      '@container (max-width:559px){.mem-panel .mem-kpiline{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));justify-content:normal}.mem-panel .mem-kpi:nth-child(2){border-left:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-kpi:nth-child(3){border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-kpi:nth-child(4){border-left:1px solid var(--dsw-alias-border-l1);border-top:1px solid var(--dsw-alias-border-l1)}.mem-panel .mem-figures[data-columns="4"]{grid-template-columns:repeat(2,minmax(0,1fr))}}',
    ].join('')
    /* panel-css:end */

    async function post(payload) {
      const response = await fetch('obsidian-mem/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const envelope = await response.json()
      if (!response.ok || envelope.ok !== true)
        throw new Error(envelope.error?.message ?? t('图谱暂不可用', 'Graph unavailable'))
      return envelope.value
    }

    // The plug-in page's 配置 form talks to its own exact route with the panel
    // route's same-origin fence header (a cross-site page cannot send that header
    // without a preflight this route never answers). Same envelope contract as the
    // graph read, but a failed answer's message is the host's own sentence — a
    // validation refusal is shown verbatim, not rewritten into a network error.
    async function settingsPost(payload) {
      const response = await fetch('obsidian-mem/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
        body: JSON.stringify(payload),
      })
      let envelope
      try {
        envelope = await response.json()
      } catch {
        envelope = null
      }
      if (!response.ok || envelope?.ok !== true) {
        const failure = new Error(
          envelope?.error?.message ?? t('配置接口不可用', 'Settings are unavailable'),
        )
        failure.code = envelope?.error?.code ?? 'unavailable'
        throw failure
      }
      return envelope.value
    }

    // The four graph-control glyphs are Obsidian's own: settings, x, wand-2 and
    // rotate-ccw copied out of the desktop icon table, all on its 24×24 grid.
    // The hand-drawn stand-ins read as rough next to each other — the gear was a
    // mitered 12-tooth polygon in a 24×28 viewBox that letterboxed it to about
    // 14px, the wand path ran past its own viewBox and lost its nib, and the
    // reset arrowhead was an 8-unit bracket where the icon has a 5-unit one, so
    // no two controls shared an optical size. `refresh` was the last hand-tuned
    // glyph left: its 9-unit arc and 6-unit arrowhead did not match rotate-ccw
    // beside it (2026-11-03 defect), so it is lucide's rotate-cw from the same
    // table — the clockwise twin of the graph's reset glyph. A string is a path
    // `d`; `[cx, cy, r]` is a circle. Both inherit the one stroke the svg declares.
    const ICONS = {
      settings: [
        'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915',
        [12, 12, 3],
      ],
      wand: [
        'm21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72',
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
    function icon(name) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        ...(ICONS[name] ?? []).map((shape) =>
          Array.isArray(shape)
            ? h('circle', {
                key: 'circle:' + shape.join(':'),
                cx: shape[0],
                cy: shape[1],
                r: shape[2],
              })
            : h('path', { key: shape, d: shape }),
        ),
      )
    }

    // The translate mark the language switch shows: the filled Material glyph, not a
    // stroke path from icon(). At 16px a stroked version of the 文/A pair closes up —
    // the two letters merge into a blob — while the solid one still reads.
    function localeIcon() {
      return h(
        'svg',
        { viewBox: '0 0 24 24', 'aria-hidden': true, focusable: 'false' },
        h('path', {
          fill: 'currentColor',
          d: 'M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z',
        }),
      )
    }

    function matches(node, query) {
      const branches = query.toLowerCase().split(/\s+OR\s+/i)
      return branches.some((branch) => {
        const terms = branch.match(/\[[^\]]+\]|(?:[^\s"]+|"[^"]*")+/g) ?? []
        return terms.every((term) => {
          const negative = term.startsWith('-')
          term = (negative ? term.slice(1) : term)
            .replace(/^\[|\]$/g, '')
            .replace(/"/g, '')
            .trim()
          const colon = term.indexOf(':')
          const field = colon < 0 ? '' : term.slice(0, colon)
          const value = (colon < 0 ? term : term.slice(colon + 1)).trim()
          const text =
            field === 'type'
              ? node.type
              : field === 'tag'
                ? (node.tags ?? []).join(' ')
                : field === 'path'
                  ? node.path
                  : field === 'file'
                    ? node.path.split('/').pop()
                    : node.title + ' ' + node.path
          const found = String(text).toLowerCase().includes(value)
          return negative ? !found : found
        })
      })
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
      const ref = React.useRef(null)
      const state = React.useRef({ renderer: null, model: null, forces: null })
      const styling = React.useMemo(() => {
        const degree = new Map()
        for (const edge of graph.edges) {
          degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
          degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
        }
        const colors = new Map(
          graph.nodes.map((node) => [
            node.id,
            groups.find((group) => group.query.trim() && matches(node, group.query))?.color,
          ]),
        )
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
        let cancelled = false
        let renderer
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
      React.useEffect(() => {
        state.current.renderer?.update(state.current.model)
      }, [graph, display, active, styling])
      React.useEffect(() => {
        state.current.renderer?.setForces(state.current.forces)
      }, [forces])
      // Recomputed per render: the effect above rebuilds the renderer on a locale
      // change, and an aria-label left in the previous language would be stale.
      const aria = t('可缩放的记忆关系图谱', 'Zoomable memory graph')
      return h('canvas', { ref, role: 'img', tabIndex: 0, 'aria-label': aria })
    }

    function GraphView({ sessionId, visible, locale: localeTag }) {
      const [scope, setScope] = React.useState('all')
      const [graph, setGraph] = React.useState({ nodes: [], edges: [], total: 0 })
      const [error, setError] = React.useState('')
      const [active, setActive] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const [expanded, setExpanded] = React.useState({})
      const [filter, setFilter] = React.useState(FILTER)
      const [groups, setGroups] = React.useState(initialGroups)
      const [display, setDisplay] = React.useState(DISPLAY)
      const [forces, setForces] = React.useState(FORCES)
      const [progression, setProgression] = React.useState(null)
      const cursor = React.useRef(0)
      const [restored, setRestored] = React.useState(false)
      const store = React.useRef(null)
      // The host builds this tab from scratch on every page load, and the route that
      // feeds it is read-only, so the browser's own storage is the only place the
      // panel's controls can be remembered (`lib/graph-settings.js`, served beside
      // this bundle). The dynamic import is what makes the read asynchronous — the
      // first render already has to draw something, and the built-in controls are a
      // graph that works.
      React.useEffect(() => {
        let live = true
        void import('/obsidian-mem/graph-settings.js')
          .then((module) => {
            if (!live) return
            store.current = module.createGraphSettingsStore({
              scope: 'all',
              filter: FILTER,
              groups: initialGroups(),
              display: DISPLAY,
              forces: FORCES,
            })
            const saved = store.current.read()
            setScope(saved.scope)
            setFilter(saved.filter)
            setGroups(saved.groups)
            setDisplay(saved.display)
            setForces(saved.forces)
            setRestored(true)
          })
          .catch(() => setRestored(true))
        return () => {
          live = false
        }
      }, [])
      React.useEffect(() => {
        // Never before the read landed: this render still holds the built-in
        // controls, and saving those would erase what was remembered.
        if (!restored) return
        store.current?.write({ scope, filter, groups, display, forces })
      }, [restored, scope, filter, groups, display, forces])
      React.useEffect(() => {
        if (!visible || !sessionId) return undefined
        let cancelled = false
        let loading = false
        const load = async () => {
          if (loading) return
          loading = true
          try {
            const value = await post({ sessionId, scope, action: 'snapshot' })
            if (!cancelled) {
              setGraph((previous) =>
                JSON.stringify(previous) === JSON.stringify(value) ? previous : value,
              )
              setError('')
            }
          } catch (cause) {
            if (!cancelled) setError(cause.message)
          } finally {
            loading = false
          }
        }
        void load()
        const timer = setInterval(load, 15000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [sessionId, scope, visible])
      React.useEffect(() => {
        cursor.current = 0
        setActive([])
      }, [sessionId])
      React.useEffect(() => {
        if (!visible || !sessionId) return undefined
        let cancelled = false
        let polling = false
        const poll = async () => {
          if (polling) return
          polling = true
          try {
            const value = await post({ sessionId, action: 'activity', cursor: cursor.current })
            if (cancelled) return
            cursor.current = value.cursor
            if (value.events.length)
              setActive((previous) =>
                [...previous, ...value.events]
                  .filter((event) => Date.now() - event.at < 3600)
                  .slice(-80),
              )
          } catch {
            /* Temporary activity failure does not invalidate a graph snapshot. */
          } finally {
            polling = false
          }
        }
        void poll()
        const timer = setInterval(poll, 700)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [sessionId, visible])
      React.useEffect(() => {
        if (progression === null) return undefined
        const timer = setTimeout(
          () => setProgression((value) => (value + 1 >= graph.nodes.length ? null : value + 1)),
          50,
        )
        return () => clearTimeout(timer)
      }, [progression, graph.nodes.length])
      const filtered = React.useMemo(() => {
        let nodes = graph.nodes.filter(
          (node) =>
            matches(node, filter.search) && (!filter.existing || node.type !== 'unresolved'),
        )
        if (progression !== null) nodes = nodes.slice(0, progression)
        let ids = new Set(nodes.map((node) => node.id))
        let edges = graph.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target))
        if (filter.tags) {
          const tags = new Map()
          for (const node of nodes)
            for (const tag of node.tags ?? []) {
              const id = 'tag:' + tag
              tags.set(id, { id, path: '#' + tag, title: '#' + tag, type: 'tag' })
              edges.push({ source: node.id, target: id })
            }
          nodes = [...nodes, ...tags.values()]
        }
        if (!filter.orphans) {
          ids = new Set(edges.flatMap((edge) => [edge.source, edge.target]))
          nodes = nodes.filter((node) => ids.has(node.id))
        }
        return { nodes, edges }
      }, [graph, filter, progression])
      const button = (name, label, callback, cls) =>
        h(
          'button',
          {
            key: name,
            type: 'button',
            className: 'clickable-icon ' + cls,
            title: label,
            'aria-label': label,
            onClick: callback,
          },
          icon(name),
        )
      const section = (id, label, content) =>
        h(
          'div',
          { key: id, className: 'graph-control-section mod-' + id },
          h(
            'button',
            {
              className: 'tree-item-self',
              type: 'button',
              'aria-expanded': !!expanded[id],
              onClick: () => setExpanded((value) => ({ ...value, [id]: !value[id] })),
            },
            icon(expanded[id] ? 'down' : 'right'),
            h('span', { className: 'graph-control-section-header' }, label),
          ),
          expanded[id] && h('div', { className: 'tree-item-children' }, content),
        )
      const toggle = (label, checked, change, disabled = false) =>
        h(
          'label',
          { key: label, className: 'setting-item mod-toggle' },
          h('span', { className: 'setting-item-name' }, label),
          h(
            'span',
            { className: 'checkbox-container' + (checked ? ' is-enabled' : '') },
            h('input', {
              type: 'checkbox',
              checked,
              disabled,
              'aria-label': label,
              onChange: (event) => change(event.target.checked),
            }),
          ),
        )
      const slider = (label, field, state, change, min, max, step = 'any') =>
        h(
          'label',
          { key: label, className: 'setting-item mod-slider' },
          h('span', { className: 'setting-item-name' }, label),
          h(
            'span',
            { className: 'setting-item-control' },
            h('output', null, step === 1 ? String(state[field]) : state[field].toFixed(2)),
            h('input', {
              type: 'range',
              min,
              max,
              step,
              value: state[field],
              'aria-label': label,
              onChange: (event) =>
                change((previous) => ({ ...previous, [field]: Number(event.target.value) })),
            }),
          ),
        )
      const play = () => setProgression(0)
      const reset = () => {
        setFilter(FILTER)
        setGroups(initialGroups())
        setDisplay(DISPLAY)
        setForces(FORCES)
      }
      return h(
        'div',
        { className: 'memgraph' },
        h('style', null, styles),
        h(GraphCanvas, {
          key: sessionId + ':' + scope,
          graph: filtered,
          display,
          forces,
          groups,
          active,
          visible,
          locale: localeTag,
          onError: setError,
        }),
        h(
          'div',
          {
            className: 'graph-controls' + (open ? '' : ' is-close'),
            role: 'region',
            'aria-label': t('图谱设置', 'Graph settings'),
          },
          button(
            'close',
            t('关闭', 'Close'),
            () => setOpen(false),
            'graph-controls-button mod-close',
          ),
          button(
            'settings',
            t('打开图谱设置', 'Open graph settings'),
            () => setOpen(true),
            'graph-controls-button mod-open',
          ),
          button(
            'wand',
            t('开始播放动画', 'Start animation'),
            play,
            'graph-controls-button mod-animate',
          ),
          button(
            'reset',
            t('恢复默认设置', 'Reset to defaults'),
            reset,
            'graph-controls-button mod-reset',
          ),
          section('filter', t('筛选', 'Filters'), [
            h(
              'div',
              { className: 'setting-item mod-search-setting', key: 'search' },
              h(
                'div',
                { className: 'search-input-container' },
                icon('search'),
                h('input', {
                  type: 'search',
                  placeholder: t('搜索文件…', 'Search notes…'),
                  value: filter.search,
                  'aria-label': t('搜索文件', 'Search notes'),
                  onChange: (event) =>
                    setFilter((value) => ({ ...value, search: event.target.value })),
                }),
              ),
            ),
            toggle(t('标签', 'Tags'), filter.tags, (tags) =>
              setFilter((value) => ({ ...value, tags })),
            ),
            toggle(t('附件', 'Attachments'), false, () => {}, true),
            toggle(
              t('仅显示已创建的笔记', 'Show created notes only'),
              filter.existing,
              (existing) => setFilter((value) => ({ ...value, existing })),
            ),
            toggle(t('孤立文件', 'Orphans'), filter.orphans, (orphans) =>
              setFilter((value) => ({ ...value, orphans })),
            ),
            h(
              'label',
              { className: 'setting-item', key: 'scope' },
              h('span', { className: 'setting-item-name' }, t('范围', 'Scope')),
              h(
                'select',
                {
                  value: scope,
                  style: { width: 108 },
                  'aria-label': t('图谱范围', 'Graph scope'),
                  onChange: (event) => setScope(event.target.value),
                },
                h('option', { value: 'all' }, t('全部记忆', 'All memories')),
                h('option', { value: 'project' }, t('当前项目', 'Current project')),
              ),
            ),
          ]),
          section('color-groups', t('颜色组', 'Color groups'), [
            ...groups.map((group, index) =>
              h(
                'div',
                {
                  key: index,
                  className: 'graph-color-group',
                  draggable: true,
                  onDragStart: (event) => event.dataTransfer.setData('text/plain', String(index)),
                  onDragOver: (event) => event.preventDefault(),
                  onDrop: (event) => {
                    event.preventDefault()
                    const from = Number(event.dataTransfer.getData('text/plain'))
                    if (!Number.isInteger(from) || from < 0 || from >= groups.length) return
                    setGroups((value) => {
                      const next = [...value]
                      next.splice(index, 0, ...next.splice(from, 1))
                      return next
                    })
                  },
                },
                h('input', {
                  type: 'text',
                  value: group.query,
                  placeholder: t('输入查询…', 'Enter a query…'),
                  'aria-label': t('颜色组查询 ', 'Color group query ') + (index + 1),
                  onChange: (event) =>
                    setGroups((value) =>
                      value.map((item, i) =>
                        i === index ? { ...item, query: event.target.value } : item,
                      ),
                    ),
                }),
                h('input', {
                  type: 'color',
                  value: group.color,
                  title: t('点击更换颜色，拖动调整顺序', 'Click to change color; drag to reorder'),
                  'aria-label': t('颜色组颜色 ', 'Color group color ') + (index + 1),
                  onChange: (event) =>
                    setGroups((value) =>
                      value.map((item, i) =>
                        i === index ? { ...item, color: event.target.value } : item,
                      ),
                    ),
                }),
                button(
                  'close',
                  t('删除颜色组 ', 'Delete color group ') + (index + 1),
                  () => setGroups((value) => value.filter((_, i) => i !== index)),
                  '',
                ),
              ),
            ),
            h(
              'div',
              { key: 'new', className: 'graph-color-button-container' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'mod-cta',
                  onClick: () => setGroups((value) => [...value, { query: '', color: '#8a5cf5' }]),
                },
                t('新建颜色组', 'New color group'),
              ),
            ),
          ]),
          section('display', t('外观', 'Appearance'), [
            toggle(t('箭头', 'Arrows'), display.arrows, (arrows) =>
              setDisplay((value) => ({ ...value, arrows })),
            ),
            slider(t('文本透明度', 'Text opacity'), 'text', display, setDisplay, -3, 3, 0.1),
            slider(t('标题文字大小', 'Label size'), 'label', display, setDisplay, 0.4, 1.6, 0.05),
            slider(t('节点大小', 'Node size'), 'size', display, setDisplay, 0.1, 5),
            slider(t('连线粗细', 'Link thickness'), 'width', display, setDisplay, 0.1, 5),
            h(
              'div',
              { className: 'setting-item mod-playback', key: 'play' },
              h(
                'button',
                { type: 'button', className: 'mod-cta', onClick: play },
                t('播放动画', 'Play animation'),
              ),
            ),
          ]),
          section('forces', t('力度', 'Force'), [
            slider(t('图谱向心力', 'Center force'), 'center', forces, setForces, 0, 1),
            slider(t('节点间的排斥力', 'Repel force'), 'repel', forces, setForces, 0, 20),
            slider(t('相连节点间的吸引力', 'Link force'), 'link', forces, setForces, 0, 1),
            slider(t('连线长度', 'Link distance'), 'distance', forces, setForces, 30, 500, 1),
          ]),
        ),
        error && h('div', { className: 'graph-message error', role: 'status' }, error),
        // The graph draws every node in scope, so there is no truncation to report.
        // What a large graph needs instead is a count: the canvas caption carries it
        // (the renderer writes its own aria-label), and this line names the same fact
        // for a reader who is looking for "how many is all of it".
        !error &&
          graph.nodes.length > 0 &&
          h(
            'div',
            { className: 'graph-count', role: 'status' },
            locale === 'en'
              ? quantity(graph.nodes.length, 'node', 'nodes') +
                  ' · ' +
                  quantity(graph.edges.length, 'link', 'links') +
                  (graph.unbound ? '' : ' · All memories')
              : String(graph.nodes.length) +
                  ' 个节点 · ' +
                  String(graph.edges.length) +
                  ' 条连接' +
                  (graph.unbound ? '' : ' · 全部记忆'),
          ),
        !error &&
          graph.nodes.length === 0 &&
          h(
            'div',
            { className: 'graph-message', role: 'status' },
            !sessionId
              ? t('打开一个会话以查看记忆图谱', 'Open a session to see its memory graph')
              : graph.unbound
                ? t('当前项目尚未绑定记忆', 'This project has no memory bound yet')
                : t('暂无记忆', 'No memories yet'),
          ),
      )
    }

    // The 记忆 panel shell: a compact masthead, a persistent search box, a
    // folder-form tab strip, then the one mounted view body. The strip lives
    // here so the tab stays usable while the served module loads; the masthead
    // lives here because the project identity and the freshness clock are the
    // same on every view; the search box lives here because 检索 is no longer a
    // tab — it is one shell-level field whose submit swaps the body for the
    // results page and whose Esc/clear returns to the last tab (design §3.1).
    // Views report their read state through onMeta, and the shell's refresh
    // bumps a key the polling views watch — one refresh action, no second poll.
    const MEMORY_VIEWS = [
      { id: 'overview', label: '概览', icon: 'overview' },
      { id: 'graph', label: '图谱', icon: 'graph' },
      { id: 'health', label: '健康', icon: 'health' },
    ]
    // The English tab labels stay beside the list rather than inside it: the list
    // is a source-shape pin in test/panel-client.test.js, so its literals stay put.
    const VIEW_LABELS_EN = { overview: 'Overview', graph: 'Graph', health: 'Health' }
    const viewLabel = (view) => (locale === 'en' ? VIEW_LABELS_EN[view.id] : view.label)

    // The search state the shell owns: one object, or null when the body is a
    // tab. `limit` starts at the view's first-page size; the results page raises
    // it itself through `更多`.
    const SEARCH_DEFAULTS = { query: '', scope: 'project', type: null, status: null, limit: 25 }

    function injectPanelCss() {
      // One <head> sheet per page, deduped by selector: the host remounts this
      // tab on every load, and re-parsing the sheet each remount is the cost the
      // graph styles already pay.
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="dsh-obsidian-mem/panel"]') !== null) return
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-obsidian-mem/panel')
      style.textContent = PANEL_CSS
      document.head.appendChild(style)
    }

    function PanelNotice({ kind, children, retry }) {
      return h(
        'div',
        {
          className: 'mem-notice' + (kind === 'loading' ? '' : ' is-' + kind),
          role: kind === 'error' ? 'alert' : 'status',
          'aria-live': kind === 'error' ? undefined : 'polite',
        },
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
      const stamp = Number(value)
      if (!Number.isFinite(stamp) || stamp <= 0) return t('数据截至 —', 'Data as of —')
      const date = new Date(stamp)
      return (
        t('数据截至 ', 'Data as of ') +
        String(date.getHours()).padStart(2, '0') +
        ':' +
        String(date.getMinutes()).padStart(2, '0')
      )
    }

    // The top bar is the strip itself: there is no separate header any more. The
    // project name and vault line it used to carry repeated what the host's own
    // sidebar already says, and a panel that is a tab strip over a body should
    // open with its tabs. What survives is the one reading no other surface gives
    // — how fresh the figures are — set small at the strip's tail beside refresh.
    //
    // The clock is still withheld when no view has reported and the current tab
    // has no poll, so 图谱 cannot show a "正在读取…" that will never resolve.
    function TabbarMeta({ meta, onRefresh, onLocale }) {
      const hasClock = meta !== null || onRefresh !== null
      let clock = '正在读取…'
      if (locale === 'en') clock = 'Loading…'
      if (meta !== null) {
        if (meta.error) clock = t('读取失败', 'Could not read')
        else if (meta.updatedAt > 0) clock = tabbarClock(meta.updatedAt)
        else if (!meta.loading) clock = t('数据截至 —', 'Data as of —')
      }
      return h(
        'div',
        { className: 'mem-tabbar-meta' },
        // A glyph rather than a printed "ZH"/"EN": the letters named the language the
        // panel was already in, so the button read as a status label instead of the
        // action a click takes. The translate mark is the shape people know from
        // browsers and docs, and title/aria-label still name the target language, so
        // nothing is lost to a screen reader. It sits before the clock because the
        // clock's text grows with the timestamp, and a button that shifts when the
        // clock ticks is one people miss.
        onLocale
          ? h(
              'button',
              {
                type: 'button',
                className: 'mem-locale',
                onClick: onLocale,
                title: t('切换到英文', 'Switch to Chinese'),
                'aria-label': t('切换到英文', 'Switch to Chinese'),
              },
              localeIcon(),
            )
          : null,
        hasClock ? h('span', { className: 'mem-clock' }, clock) : null,
        onRefresh
          ? h(
              'button',
              {
                type: 'button',
                className: 'mem-refresh',
                onClick: onRefresh,
                title: t('刷新记忆数据', 'Refresh memory data'),
                'aria-label': t('刷新记忆数据', 'Refresh memory data'),
              },
              icon('refresh'),
            )
          : null,
      )
    }

    function MemoryTabs({ value, change, meta, onRefresh, onLocale }) {
      const refs = React.useRef([])
      const press = (event, index) => {
        const last = MEMORY_VIEWS.length - 1
        let next = null
        if (event.key === 'ArrowRight') next = index === last ? 0 : index + 1
        else if (event.key === 'ArrowLeft') next = index === 0 ? last : index - 1
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = last
        if (next === null) return
        event.preventDefault()
        change(MEMORY_VIEWS[next].id)
        refs.current[next]?.focus()
      }
      return h(
        'div',
        { className: 'mem-tabbar' },
        h(
          'div',
          { className: 'mem-tabs', role: 'tablist', 'aria-label': t('记忆视图', 'Memory view') },
          MEMORY_VIEWS.map((view, index) =>
            h(
              'button',
              {
                key: view.id,
                ref: (node) => {
                  refs.current[index] = node
                },
                type: 'button',
                role: 'tab',
                id: 'obsidian-mem-tab-' + view.id,
                'aria-selected': value === view.id,
                'aria-controls': 'obsidian-mem-panel',
                tabIndex: value === view.id ? 0 : -1,
                className: 'mem-tab',
                onClick: () => change(view.id),
                onKeyDown: (event) => press(event, index),
              },
              h('span', { className: 'mem-tab-icon', 'aria-hidden': true }, icon(view.icon)),
              h('span', { className: 'mem-tab-label' }, viewLabel(view)),
            ),
          ),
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
      // `search` is null while the body is a tab; an object means the body is the
      // results page. The box keeps its text in `draft`, which survives entering
      // search mode — the field is never cleared just because a run started.
      const [search, setSearch] = React.useState(null)
      const [draft, setDraft] = React.useState('')
      const [views, setViews] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [attempt, setAttempt] = React.useState(0)
      const [meta, setMeta] = React.useState(null)
      const [refreshKey, setRefreshKey] = React.useState(0)
      // The module locale is mutable and every copy reads it at render, but React
      // only repaints when a state changes: this twin is what makes a language switch
      // repaint the shell and re-import the served views in the new language.
      const [localeValue, setLocaleValue] = React.useState(locale)
      // The caret target for a view's jump: the field lives in SearchBox, but its
      // node ref is owned here so "去检索" can focus it without a second input.
      const searchField = React.useRef(null)
      const report = React.useRef(null)
      if (report.current === null) report.current = (next) => setMeta(next)
      // The module locale is set FIRST: the re-render below reads it in the same
      // commit, so every t() call already speaks the new language, and the import
      // effect sees the matching value when it rebuilds the views.
      const toggleLocale = () => {
        const next = locale === 'en' ? 'zh' : 'en'
        setLocale(next)
        setLocaleValue(next)
      }
      React.useEffect(() => injectPanelCss(), [])
      React.useEffect(() => {
        if (!visible) return undefined
        let live = true
        void import('/obsidian-mem/memory-panel.js')
          .then((module) => {
            if (live) setViews(module.createMemoryViews({ React, locale }))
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
        setAttempt((count) => count + 1)
      }
      // The search field is a shell control with three exits: Esc, the clear
      // button, or any tab. Leaving search mode is one operation here, so there is
      // exactly one place that can drop back to a tab; the clear button (and Esc,
      // matching a native search input) also empties the field, while a tab click
      // keeps the typed text so pressing Enter again repeats the search.
      const leaveSearch = () => setSearch(null)
      const clearSearch = () => {
        setSearch(null)
        setDraft('')
      }
      const submitSearch = (text) => {
        const query = String(text ?? '').trim()
        // An empty query is not a search: no request, no mode change (design §6.3).
        if (query === '') return
        setSearch({ ...SEARCH_DEFAULTS, query })
      }
      const chooseView = (next) => {
        leaveSearch()
        setView(next)
      }
      // The results page does not own the query or the filters — the box above it
      // does — so a chip asks the shell for the change, and the shell answers by
      // rewriting the one search object the view reads. That keeps a single owner
      // and makes the chip click one state change plus one read, not two runs.
      const refineSearch = (field, value) => {
        setSearch((current) => {
          if (current === null) return current
          if (field !== 'scope' && field !== 'type' && field !== 'status') return current
          return { ...current, [field]: value, limit: SEARCH_DEFAULTS.limit }
        })
      }
      // "显示更多" is the same single-owner rule as a filter: the page size lives in
      // the one search object, so the view reports the request instead of running
      // with a limit the shell does not know about. Otherwise a retry after an error
      // on a 50-row page would silently drop back to 25.
      const widenSearch = (next) => {
        setSearch((current) => (current === null ? current : { ...current, limit: next }))
      }
      // A view's jump keeps its meaning without the retired 检索 tab: 概览's
      // "去检索" targets the new search box, so it puts the caret there rather than
      // opening a second input (design §3.4 keeps the jump semantics).
      const jump = (target) => {
        if (target === 'search') {
          searchField.current?.focus?.()
          return
        }
        leaveSearch()
        setView(target)
      }
      // The 检索 page owns its submit action and the graph polls itself, so
      // the masthead refresh belongs to the two polling reads only.
      const polling = view === 'overview' || view === 'health'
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
            ? failure
              ? h(PanelNotice, { kind: 'error', retry }, failure)
              : h(PanelNotice, { kind: 'loading' }, t('正在读取记忆…', 'Loading memories…'))
            : h(views.SearchView, {
                sessionId,
                query: search.query,
                scope: search.scope,
                type: search.type,
                status: search.status,
                limit: search.limit,
                visible,
                onFilter: refineSearch,
                onLimit: widenSearch,
                onClose: leaveSearch,
              })
      else if (view === 'graph') content = h(GraphView, { sessionId, visible, locale: localeValue })
      else if (views === null)
        content = failure
          ? h(PanelNotice, { kind: 'error', retry }, failure)
          : h(PanelNotice, { kind: 'loading' }, t('正在读取记忆…', 'Loading memories…'))
      else if (view === 'overview')
        content = h(views.OverviewView, {
          sessionId,
          visible,
          onJump: jump,
          onMeta: report.current,
          refreshKey,
        })
      else
        content = h(views.HealthView, {
          sessionId,
          visible,
          onJump: jump,
          onMeta: report.current,
          refreshKey,
        })
      return h(
        'div',
        { className: 'mem-panel' },
        h(MemoryTabs, {
          value: view,
          change: chooseView,
          meta,
          onRefresh: polling ? () => setRefreshKey((count) => count + 1) : null,
          onLocale: toggleLocale,
        }),
        h(SearchBox, {
          fieldRef: searchField,
          value: draft,
          onDraft: setDraft,
          onSubmit: submitSearch,
          onClear: clearSearch,
        }),
        h(
          'div',
          {
            className: 'mem-view',
            role: 'tabpanel',
            id: 'obsidian-mem-panel',
            'aria-labelledby': 'obsidian-mem-tab-' + view,
            tabIndex: 0,
          },
          content,
        ),
      )
    }

    // The shell's one search field. It is deliberately dumb: the draft text and the
    // search state belong to MemoryPanel, so leaving search mode is a single shell
    // decision and the box can never grow a second state of its own. The input's
    // ref is passed in (`fieldRef`) so the shell's own tab jumps can put the caret
    // here without owning a second field.
    function SearchBox({ fieldRef, value, onDraft, onSubmit, onClear }) {
      const clear = () => {
        onClear()
        fieldRef.current?.focus?.()
      }
      return h(
        'form',
        {
          className: 'mem-searchbar',
          role: 'search',
          onSubmit: (event) => {
            event.preventDefault()
            onSubmit(value)
          },
        },
        h(
          'div',
          {
            className: 'mem-search-field',
            // The icon and the padding belong to the control: a click anywhere in the
            // field puts the caret in the input. A click that starts on a button (the
            // clear control) is left alone — it owns its own focus handoff.
            onClick: (event) => {
              if (
                typeof event?.target?.closest === 'function' &&
                event.target.closest('button') !== null
              )
                return
              fieldRef.current?.focus?.()
            },
          },
          h('span', { className: 'mem-search-icon', 'aria-hidden': true }, icon('search')),
          h('input', {
            type: 'search',
            className: 'mem-search-input',
            ref: fieldRef,
            value,
            placeholder: t('搜索记忆…', 'Search memories…'),
            'aria-label': t('搜索记忆', 'Search memories'),
            onChange: (event) => onDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClear()
              }
            },
          }),
          value.trim() === ''
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  className: 'mem-search-clear',
                  title: t('清空搜索', 'Clear search'),
                  'aria-label': t('清空搜索', 'Clear search'),
                  onClick: (event) => {
                    event?.stopPropagation?.()
                    clear()
                  },
                },
                icon('close'),
              ),
        ),
        h(
          'button',
          {
            type: 'submit',
            className: 'mem-search-submit',
            'aria-label': t('检索', 'Search'),
          },
          t('检索', 'Search'),
        ),
      )
    }

    // ── the plug-in page's 配置 section ─────────────────────────────────────────
    //
    // The owner asked for graphical settings on DSH's own Plugins page instead of a
    // hand-edited profile patch. DSH renders a bundle's configuration section when
    // the bundle registers the `plugins.bundle.config` slot seat keyed by package
    // name; this file is the client half — the host projects `Config` into `fields`
    // and the form renders whatever it is sent, so a future field needs no client
    // change (unknown paths still render, under 其他, labelled by their raw path).
    //
    // Everything here is inline styling with host tokens: the plugin-page section
    // is not inside the memory panel's sheet, so it adds no stylesheet and no
    // class-contract entry.
    const PACKAGE_NAME = 'dsh-obsidian-mem'
    // A remount of this bundle is what "applied" means; 600 ms is frequent enough
    // to feel immediate and rare enough not to hammer the route while it reloads.
    const SETTINGS_POLL_MS = 600
    // Longer than a Loader remount takes. After this the page says the plugin never
    // answered instead of spinning, and points at the diagnostics tool.
    const SETTINGS_POLL_TIMEOUT_MS = 20000
    // The order the page reads top to bottom. `other` is last because it is the
    // honest home of anything this build has no group or label for.
    const SETTINGS_GROUP_ORDER = ['basic', 'curation', 'budget', 'distill', 'retrieval', 'other']
    const SETTINGS_GROUPS = {
      basic: {
        title: ['基础', 'Basics'],
        paths: ['vaultPath', 'initGitOnCreate', 'injectBrief', 'bindHint'],
      },
      curation: {
        title: ['采集与整理', 'Capture & curation'],
        paths: ['autoCapture', 'captureIdleMs', 'autoCurate', 'autoReview'],
      },
      budget: {
        title: ['上下文预算', 'Context budget'],
        paths: [
          'briefBudgetChars',
          'briefConventionMode',
          'recallBudgetChars',
          'failureRecall',
          'hotCapacityChars',
          'hotArchiveRatio',
        ],
      },
      distill: { title: ['模型蒸馏', 'Model distillation'], prefix: 'distill.' },
      retrieval: {
        title: ['检索', 'Retrieval'],
        paths: ['indexBackend', 'retrievalEngine'],
        prefix: 'retrievalProvider.',
      },
      other: { title: ['其他', 'Other'] },
    }
    // The two model-route groups need a paragraph: their values encode a decision
    // (which transport, which boundary) rather than a preference, and the wrong
    // combination is refused at save without saying which field was wrong.
    const SETTINGS_GROUP_HINTS = {
      distill: [
        'transport=host 时（默认），provider 填 DSH「设置 → 模型」里已添加的路由 ID，model 填该路由下的模型 ID；两项都留空时，使用最近一次对话的模型。transport=http 时直接调用 endpoint 指向的 OpenAI 兼容服务，它的 Base URL 与 API Key 写在这里，不写进 DSH 模型设置。',
        'With transport=host (the default), provider is a route ID added under DSH Settings → Models and model is a model on it; leave both empty to use the model from the latest conversation. With transport=http the form calls the OpenAI-compatible endpoint directly, so its Base URL and API key belong here rather than in DSH model settings.',
      ],
      retrieval: [
        '本机原生 embed 服务用 embed 协议 + loopback；OpenAI 兼容的 embedding 服务用 openai 协议 + remote（此时不能开启重排）。远端模型的向量维度与本地不同，切换后要重建索引。',
        'Use the embed contract with loopback for a local plugin embedding service, or the openai contract with remote for an OpenAI-compatible embedding service (rerank cannot be on then). A remote model has different dimensions, so rebuild the index after switching.',
      ],
    }
    // Labels for the fields this build knows. A path absent here is a field the host
    // added after this client shipped: it renders with its raw path and the host's
    // current value, so the page never silently drops a setting.
    const SETTINGS_LABELS = {
      vaultPath: ['记忆库路径', 'Memory vault path'],
      initGitOnCreate: ['新建记忆库时初始化 Git', 'Initialize Git when creating the vault'],
      injectBrief: ['每轮注入项目简报', 'Inject the project brief each turn'],
      bindHint: ['未绑定项目提示', 'Unbound-project hint'],
      autoCapture: ['自动采集', 'Automatic capture'],
      captureIdleMs: ['采集空闲阈值（毫秒）', 'Capture idle threshold (ms)'],
      autoCurate: ['自动整理', 'Automatic curation'],
      autoReview: ['自动审阅提案', 'Automatic proposal review'],
      briefBudgetChars: ['简报预算（字符）', 'Brief budget (chars)'],
      briefConventionMode: ['约定索引模式', 'Convention index mode'],
      recallBudgetChars: ['召回预算（字符）', 'Recall budget (chars)'],
      failureRecall: ['失败触发召回', 'Failure-triggered recall'],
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
    // Enum option labels are bilingual too; the value the host validates is never
    // translated — only what the option prints.
    const SETTINGS_ENUM_LABELS = {
      summary: ['摘要', 'Summary'],
      flat: ['平铺', 'Flat'],
      auto: ['自动', 'Auto'],
      sqlite: ['SQLite', 'SQLite'],
      scan: ['扫描', 'Scan'],
      lexical: ['词法', 'Lexical'],
      sparse: ['稀疏', 'Sparse'],
      hybrid: ['混合', 'Hybrid'],
      // The model-route vocabulary (added with the local/cloud transport). Each
      // prints its Chinese meaning plus the raw token, so a reader can match the
      // option against the config file and README without guessing.
      host: ['宿主模型（host）', 'Host model (host)'],
      http: ['HTTP 端点（http）', 'HTTP endpoint (http)'],
      loopback: ['本机回环（loopback）', 'Loopback (loopback)'],
      remote: ['远端服务（remote）', 'Remote (remote)'],
      'openai-chat': ['OpenAI 兼容对话（openai-chat）', 'OpenAI-compatible chat (openai-chat)'],
      embed: ['插件原生向量（embed）', 'Plugin embed contract (embed)'],
      openai: ['OpenAI 兼容向量（openai）', 'OpenAI-compatible embeddings (openai)'],
    }
    // One line under a field's control saying what the value does and, where it
    // matters, what shape the host expects — the labels alone name a field but do
    // not tell a reader what to type. Every known path gets one; a path this build
    // has never seen (a host that grew a field) gets no invented description, the
    // same fallback rule the labels follow.
    const SETTINGS_FIELD_HINTS = {
      vaultPath: [
        '记忆库的绝对路径；项目笔记与长期记忆都写在这里。',
        'Absolute path of the vault where project notes and long-term memory are written.',
      ],
      initGitOnCreate: [
        '首次创建记忆库时顺便 git init，方便追溯笔记历史。',
        'Run git init when the vault is first created, so note history can be traced.',
      ],
      injectBrief: [
        '每轮对话开始时，把项目简报注入上下文。',
        'Inject the project brief into context at the start of each turn.',
      ],
      bindHint: [
        '当前目录尚未绑定项目时，提醒你绑定一次。',
        'Remind you to bind the project once when the working directory is unbound.',
      ],
      autoCapture: [
        '对话空闲后，自动把本段内容整理成记忆候选。',
        'After a conversation goes idle, capture it as memory candidates automatically.',
      ],
      captureIdleMs: [
        '连续多久没有新消息才触发采集（毫秒）。',
        'How long a conversation must stay idle before capture runs (ms).',
      ],
      autoCurate: [
        '自动整理记忆：合并、归档、降级，但从不删除。',
        'Curate memory automatically: merge, archive and downgrade — never delete.',
      ],
      autoReview: [
        '自动审阅蒸馏提案；关闭后提案留在收件箱等人工处理。',
        'Review distilled proposals automatically; when off they wait in the inbox for a human.',
      ],
      briefBudgetChars: [
        '每轮注入简报的字符上限。',
        'Character limit for the brief injected each turn.',
      ],
      briefConventionMode: [
        '约定索引的呈现方式：摘要一行一条，平铺则逐条展开。',
        'How the convention index is presented: one summary line each, or expanded.',
      ],
      recallBudgetChars: [
        '每轮自动召回的字符上限。',
        'Character limit for the recall injected each turn.',
      ],
      failureRecall: [
        '工具失败时额外召回一次，用旧踩坑帮你避免重复犯错。',
        'Trigger an extra recall when a tool fails, so recorded pitfalls can help.',
      ],
      hotCapacityChars: [
        '常驻热层（_meta/hot.md）的字符上限；写满后归档最旧条目。',
        'Character limit of the always-injected hot file (_meta/hot.md); overflow is archived.',
      ],
      hotArchiveRatio: [
        '热层占用超过该比例时开始归档最旧条目（0–1）。',
        'Fraction of the hot capacity above which the oldest entries are archived (0–1).',
      ],
      'distill.provider': [
        'DSH「设置 → 模型」里已添加的路由 ID；与 model 同时填写或同时留空。',
        'Route ID added under DSH Settings → Models; set it with model or leave both empty.',
      ],
      'distill.model': [
        '该路由下的模型 ID；留空时使用最近一次对话的模型。',
        'Model ID on that route; empty uses the model from the latest conversation.',
      ],
      'distill.transport': [
        'host：用 DSH 已挂载的模型路由；http：直接调用 OpenAI 兼容的 /chat/completions 端点（适合 Codex/CLI）。',
        "host uses DSH's mounted model route; http calls an OpenAI-compatible /chat/completions endpoint directly (for Codex/CLI).",
      ],
      'distill.egress': [
        'loopback 只允许本机 127.0.0.1/::1；remote 是显式出站决定，允许任意 http(s) 主机。',
        'loopback only permits this machine (127.0.0.1/::1); remote is an explicit egress decision allowing any http(s) host.',
      ],
      'distill.endpoint': [
        'API 基址，写到版本路径为止（如 …/compatible-mode/v1），不要带 /chat/completions；transport 为 http 时必填。',
        'API base URL ending at the version path (e.g. …/compatible-mode/v1), without /chat/completions; required with transport http.',
      ],
      'distill.apiStyle': [
        '线上协议；目前只支持 OpenAI 兼容的 chat completions SSE。',
        'Wire protocol; currently OpenAI-compatible chat completions SSE only.',
      ],
      'distill.apiKeyEnv': [
        '存放 API Key 的环境变量名（不是 Key 本身），如 QWEN_API_KEY；留空则不带 Authorization。',
        'Name of the env var holding the API key (not the key), e.g. QWEN_API_KEY; empty sends no Authorization.',
      ],
      'distill.maxItems': [
        '每批蒸馏最多产出多少条候选。',
        'Maximum candidates produced per distillation pass.',
      ],
      'distill.minConfidence': [
        '低于该置信度的候选会被丢弃（0–1）。',
        'Candidates below this confidence are dropped (0–1).',
      ],
      'distill.maxInputChars': [
        '一次蒸馏最多读入的会话字符数，超出会截断。',
        'Maximum conversation characters read in one pass; longer input is truncated.',
      ],
      'distill.maxOutputTokens': [
        '模型单次最多生成的 token 数；上限 4000。',
        'Maximum tokens the model may generate per call (capped at 4000).',
      ],
      'distill.timeoutMs': [
        '单次蒸馏请求的超时；远端大模型建议 300000。',
        'Timeout for one distillation request; 300000 is reasonable for a large remote model.',
      ],
      'distill.maxRetries': ['失败后最多重试几次。', 'Maximum retries after a failure.'],
      'distill.dryRun': [
        '只产出提案、不写入记忆库，用来安全试跑。',
        'Produce proposals without writing to the vault — for safe trial runs.',
      ],
      'distill.learnHabits': [
        '从对话里学习你的操作习惯（习惯：指令）。',
        'Learn your working habits from conversations (习惯： directives).',
      ],
      indexBackend: [
        '索引存储方式：自动选择、SQLite FTS5，或直接扫描文件。',
        'Index storage: auto, SQLite FTS5, or scanning files directly.',
      ],
      retrievalEngine: [
        '检索方式：词法（FTS）、稀疏向量，或两者混合。',
        'Retrieval mode: lexical (FTS), sparse vectors, or a hybrid of both.',
      ],
      'retrievalProvider.enabled': [
        '启用外部 embedding 服务；关闭时只用词法检索。',
        'Enable the external embedding service; off means lexical retrieval only.',
      ],
      'retrievalProvider.egress': [
        'loopback 只允许本机 127.0.0.1/::1；remote 允许任意 http(s) 主机。',
        'loopback only permits this machine (127.0.0.1/::1); remote allows any http(s) host.',
      ],
      'retrievalProvider.endpoint': [
        'embed 协议填插件向量服务基址（如 http://127.0.0.1:8790）；openai 协议填兼容 /v1 基址。',
        'For embed give the plugin embedding base URL (e.g. http://127.0.0.1:8790); for openai give the /v1-compatible base.',
      ],
      'retrievalProvider.apiStyle': [
        'embed：插件原生 /embed 契约；openai：OpenAI 兼容 /embeddings。openai 下不能开启重排。',
        'embed: the plugin /embed contract; openai: OpenAI-compatible /embeddings. rerank cannot be on with openai.',
      ],
      'retrievalProvider.apiKeyEnv': [
        '存放 API Key 的环境变量名（不是 Key 本身）；缺失时直接报 provider-credential。',
        'Name of the env var holding the API key (not the key); a missing one reports provider-credential.',
      ],
      'retrievalProvider.model': [
        'embedding 模型 ID；本地服务可写它对外提供的模型名。',
        'Embedding model ID; a local service may accept the model name it serves.',
      ],
      'retrievalProvider.dimensions': [
        '向量维度，必须与模型输出一致；换远端模型前要重建索引。',
        'Vector dimensions, must match the model output; rebuilding the index is required before switching models.',
      ],
      'retrievalProvider.timeoutMs': [
        '单次 embedding 请求的超时（毫秒）。',
        'Timeout for one embedding request (ms).',
      ],
      'retrievalProvider.rerank': [
        '对召回候选做重排；openai 协议下不可用。',
        'Rerank recall candidates; unavailable with the openai API style.',
      ],
      ignoreGlobs: [
        '不参与采集和索引的路径模式，每行一个。',
        'Path patterns excluded from capture and indexing, one per line.',
      ],
    }
    // A non-writable answer says why. `layer-override` and `config-invalid` are the
    // two the corrected host read adds (C1/I1): one means a higher patch layer owns
    // the row, the other that the stored row cannot be trusted; both are reported by
    // their own banner below, this table is the generic reason vocabulary.
    const SETTINGS_WRITE_REASONS = {
      'editor-unavailable': ['配置服务不可用', 'the config service is unavailable'],
      'entry-missing': ['未找到插件配置行', 'the plugin row was not found'],
      'layer-override': ['上层补丁覆盖了该配置行', 'a higher patch layer overrides the row'],
      'config-invalid': ['存储的配置无法通过校验', 'the stored configuration is invalid'],
    }
    // Inline styles, host tokens only. The section lives on DSH's own page, which
    // already owns type and spacing, so this is a compact form rather than a second
    // design system: label column, control column, one hairline per group.
    const SETTINGS_STYLE = {
      section: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: 1.6,
      },
      group: {
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        paddingTop: '10px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      groupTitle: {
        margin: 0,
        fontSize: '12px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      row: {
        display: 'grid',
        gridTemplateColumns: 'minmax(160px, 220px) minmax(0, 1fr)',
        gap: '4px 12px',
        alignItems: 'center',
        padding: '4px 0',
      },
      label: { color: 'var(--dsw-alias-label-primary)' },
      control: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '5px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
      },
      // Mobile-style switch for booleans (the owner asked for a toggle button, not a
      // checkbox): a real button with role=switch, inline tokens only, so the form
      // still adds no stylesheet class and keeps its inline-style contract.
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
      // In the dark palette `brand-primary` is near-white (#f9fafb), so a white knob
      // on the ON track was invisible — three featureless white pills. `bg-base` is
      // near-black there and white in the light palette, so the ON knob now contrasts
      // on its own track in both themes without hardcoding a theme conditional.
      switchKnobOn: { left: '18px', background: 'var(--dsw-alias-bg-base)' },
      area: { minHeight: '72px', resize: 'vertical' },
      hint: {
        margin: 0,
        fontSize: '11px',
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-secondary)',
      },
      // A group-level explanation sits above the fields it applies to, so the
      // distill pair reads as "pick a host route" rather than "type API client
      // parameters the plugin cannot use".
      groupHint: {
        margin: '0 0 8px',
        fontSize: '11px',
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-secondary)',
      },
      notice: {
        margin: 0,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      error: { margin: 0, color: 'var(--dsw-alias-state-error-primary)' },
      success: { margin: 0, color: 'var(--dsw-alias-state-success-primary)' },
      actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
      button: {
        padding: '5px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        cursor: 'pointer',
      },
      primary: {
        padding: '5px 12px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontWeight: 600,
        cursor: 'pointer',
      },
      disabled: { opacity: 0.55, cursor: 'default' },
      // The control column stacks its control, the quiet default hint and the
      // advisory field error, so a row never reflows when the error appears.
      fieldCell: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      defaultHint: {
        fontSize: '11px',
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-secondary)',
      },
      fieldError: {
        margin: 0,
        fontSize: '11px',
        lineHeight: 1.5,
        color: 'var(--dsw-alias-state-error-primary)',
      },
    }

    // A field's group: an explicit path list for the single-level fields, a prefix
    // for the two nested blocks, and `other` for anything this build did not know
    // when it was written — the host can grow a field without a client release.
    function settingsGroupOf(path) {
      for (const id of SETTINGS_GROUP_ORDER) {
        const group = SETTINGS_GROUPS[id]
        if (Array.isArray(group.paths) && group.paths.includes(path)) return id
        if (typeof group.prefix === 'string' && path.startsWith(group.prefix)) return id
      }
      return 'other'
    }
    // The Plugins page's collapsed summary: one quiet line, the section title and
    // nothing that pretends to be a reading.
    function settingsSummary() {
      return h(
        'p',
        {
          style: {
            margin: 0,
            fontSize: '12px',
            lineHeight: 1.6,
            color: 'var(--dsw-alias-label-secondary)',
          },
        },
        t('记忆与整理配置', 'Memory & curation settings'),
      )
    }
    const settingsLabel = (path) => {
      const pair = SETTINGS_LABELS[path]
      return pair === undefined ? String(path) : t(pair[0], pair[1])
    }
    const settingsHint = (path) => {
      const pair = SETTINGS_FIELD_HINTS[path]
      return pair === undefined ? null : t(pair[0], pair[1])
    }
    const settingsEnumLabel = (value) => {
      const pair = SETTINGS_ENUM_LABELS[value]
      return pair === undefined ? String(value) : t(pair[0], pair[1])
    }
    const settingsReasonLabel = (reason) => {
      const pair = SETTINGS_WRITE_REASONS[reason]
      return pair === undefined ? String(reason) : t(pair[0], pair[1])
    }
    // The dotted path is the host's projection of the schema. Both directions are
    // needed: read one leaf out of the nested current config, write one leaf into
    // the nested draft a save sends back.
    function settingsGetPath(values, path) {
      let node = values
      for (const key of String(path).split('.')) {
        if (node === null || typeof node !== 'object') return undefined
        node = node[key]
      }
      return node
    }
    function settingsSetPath(target, path, value) {
      const keys = String(path).split('.')
      let node = target
      for (const key of keys.slice(0, -1)) {
        if (node[key] === null || typeof node[key] !== 'object' || Array.isArray(node[key]))
          node[key] = {}
        node = node[key]
      }
      node[keys[keys.length - 1]] = value
    }
    const settingsClone = (value) =>
      value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    // The host field type names the control. `array` is accepted beside the
    // documented `stringArray`; an unknown type falls back to a text input so a
    // future leaf still renders instead of disappearing.
    function settingsKindOf(field) {
      if (Array.isArray(field?.enum)) return 'enum'
      const type = String(field?.type ?? 'string')
      // The corrected host projects one CONFIG_RANGES table: an integer leaf keeps
      // type `number` and carries `integer: true`. The old `integer` type name is
      // still accepted so an older projection keeps rendering the same control.
      if (type === 'number' && field?.integer === true) return 'integer'
      if (type === 'boolean' || type === 'enum' || type === 'integer' || type === 'number')
        return type
      if (type === 'stringArray' || type === 'array') return 'stringArray'
      return 'string'
    }
    // What the control holds versus what the host validates: numbers arrive as
    // numbers but a controlled number input edits strings; arrays are one item per
    // line in the textarea and split back on save.
    function settingsControlValue(field, value) {
      const kind = settingsKindOf(field)
      if (kind === 'boolean') return value === true
      if (kind === 'stringArray')
        return Array.isArray(value) ? value.map((item) => String(item)).join('\n') : ''
      if (value === undefined || value === null) return ''
      return String(value)
    }
    function settingsFieldValue(field, control) {
      const kind = settingsKindOf(field)
      if (kind === 'boolean') return control === true
      if (kind === 'integer' || kind === 'number') {
        const number = Number(control)
        if (!Number.isFinite(number)) return control
        return kind === 'integer' ? Math.trunc(number) : number
      }
      if (kind === 'stringArray')
        return String(control ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
      return String(control ?? '')
    }
    const settingsDraftOf = (fields, values) => {
      const draft = {}
      for (const field of fields) {
        const path = String(field?.path ?? '')
        if (path === '') continue
        draft[path] = settingsControlValue(field, settingsGetPath(values, path))
      }
      return draft
    }
    const settingsDefaultsDraft = (fields, defaults, values) => {
      const draft = {}
      for (const field of fields) {
        const path = String(field?.path ?? '')
        if (path === '') continue
        let value = settingsGetPath(defaults, path)
        if (value === undefined) {
          if (field !== null && typeof field === 'object' && Object.hasOwn(field, 'default'))
            value = field.default
          else value = settingsGetPath(values, path)
        }
        draft[path] = settingsControlValue(field, value)
      }
      return draft
    }
    // The complete nested object a save sends: the current wire values are the base
    // (so any field the host did not project keeps its current value) and every
    // projected path is overwritten with the draft.
    function settingsValuesOf(fields, draft, current) {
      const values = settingsClone(current) ?? {}
      for (const field of fields) {
        const path = String(field?.path ?? '')
        if (path === '') continue
        settingsSetPath(values, path, settingsFieldValue(field, draft[path]))
      }
      return values
    }
    // ── advisory validation and default hints ──────────────────────────────────
    //
    // The host is the authority (its save refuses invalid values); these checks exist
    // so the two most common graphical-form mistakes are named inline before a round
    // trip, and so the docs' "defaults and inline validation" is true. They only
    // disable save — nothing here claims to replace the host's validation.
    const SETTINGS_PAIR_RULE = ['distill.provider', 'distill.model']
    function settingsNumberError(field, control, kind) {
      const raw = String(control ?? '').trim()
      if (raw === '') return t('请输入数字', 'Enter a number')
      const number = Number(raw)
      if (!Number.isFinite(number)) return t('请输入数字', 'Enter a number')
      if (kind === 'integer' && !Number.isInteger(number))
        return t('必须是整数', 'Must be a whole number')
      if (typeof field?.min === 'number') {
        const exclusive = field.exclusiveMin === true
        if (exclusive ? number <= field.min : number < field.min)
          return t(
            (exclusive ? '必须大于 ' : '不能小于 ') + String(field.min),
            (exclusive ? 'Must be greater than ' : 'Must be at least ') + String(field.min),
          )
      }
      if (typeof field?.max === 'number') {
        const exclusive = field.exclusiveMax === true
        if (exclusive ? number >= field.max : number > field.max)
          return t(
            (exclusive ? '必须小于 ' : '不能大于 ') + String(field.max),
            (exclusive ? 'Must be less than ' : 'Must be at most ') + String(field.max),
          )
      }
      return null
    }
    function settingsFieldError(field, control) {
      const kind = settingsKindOf(field)
      if (kind === 'integer' || kind === 'number') return settingsNumberError(field, control, kind)
      return null
    }
    // A scalar default is worth one quiet hint. Objects/arrays (and a field the host
    // sent no default for) get none; booleans read as a word rather than "true".
    function settingsDefaultHint(field) {
      if (field === null || typeof field !== 'object' || !Object.hasOwn(field, 'default'))
        return null
      const value = field.default
      if (value === null || typeof value === 'object') return null
      if (typeof value === 'boolean') return value ? t('开', 'on') : t('关', 'off')
      if (settingsKindOf(field) === 'enum') return settingsEnumLabel(value)
      const shown = String(value)
      return shown === '' ? t('空', 'empty') : shown
    }
    // The host's own pair rule, mirrored so a one-sided distill route is named where
    // the reader is typing instead of after a refused save. Only when both fields are
    // projected: an older/short projection must not invent a rule it cannot show.
    function settingsRoutePairBroken(fields, draft) {
      const projected = new Set(fields.map((field) => String(field?.path ?? '')))
      if (!SETTINGS_PAIR_RULE.every((path) => projected.has(path))) return false
      const set = (path) => String(draft[path] ?? '').trim() !== ''
      return set(SETTINGS_PAIR_RULE[0]) !== set(SETTINGS_PAIR_RULE[1])
    }
    // The read-only banner is the client's own copy: the two conditions the corrected
    // host can report need different actions, and naming the wrong file would send
    // the user to the wrong one. The host `message` is only a fallback detail.
    function settingsReadOnlyNotice(payload) {
      const detail =
        payload.message === '' ? '' : t('（' + payload.message + '）', ' (' + payload.message + ')')
      if (payload.reason === 'layer-override')
        return (
          t(
            '当前配置来自上层 home 补丁（$DSH_HOME/cordis.patch.yml），它的优先级高于 profile 补丁，所以这个页面无法写入。请把该行配置移到 profile 的 cordis.patch.yml（并删除 home 补丁里的这一行），然后点击刷新。',
            'The configuration comes from the home patch layer ($DSH_HOME/cordis.patch.yml), which outranks the profile patch, so this page cannot write it. Move this row into the profile cordis.patch.yml (and delete it from the home patch), then refresh.',
          ) + detail
        )
      if (payload.reason === 'config-invalid' || payload.readError !== '')
        return (
          t('存储的配置未通过校验：', 'The stored configuration failed validation: ') +
          (payload.readError !== ''
            ? payload.readError
            : payload.message === ''
              ? t('未知错误', 'unknown error')
              : payload.message) +
          t(
            '。表单为只读；请修正 profile 的 cordis.patch.yml 后点击刷新。',
            '. The form is read-only; fix the profile cordis.patch.yml, then refresh.',
          )
        )
      if (payload.reason === 'entry-missing')
        return (
          t(
            '当前配置为只读：没有找到本插件的配置行。',
            'The configuration is read-only: no plugin row was found.',
          ) +
          t(
            '请确认插件已启用或重新安装后点击刷新。',
            ' Confirm the plugin is enabled or reinstall it, then refresh.',
          ) +
          detail
        )
      if (payload.reason === 'editor-unavailable')
        return (
          t(
            '当前配置为只读：配置编辑服务不可用。',
            'The configuration is read-only: the config editing service is unavailable.',
          ) +
          t(
            '请在 profile 的 cordis.patch.yml 中修改。',
            ' Edit the profile cordis.patch.yml instead.',
          ) +
          detail
        )
      return (
        t('当前配置为只读', 'The configuration is read-only') +
        (payload.reason === ''
          ? ''
          : t(
              '（' + settingsReasonLabel(payload.reason) + '）',
              ' (' + settingsReasonLabel(payload.reason) + ')',
            )) +
        detail +
        t('。', '.')
      )
    }

    function SettingsSection() {
      const [readState, setReadState] = React.useState({ state: 'loading', message: '' })
      const [payload, setPayload] = React.useState(null)
      const [draft, setDraft] = React.useState({})
      const [baseline, setBaseline] = React.useState({})
      const [saveState, setSaveState] = React.useState(null)
      const [attempt, setAttempt] = React.useState(null)
      // A settled read or poll must not touch state after the page unmounts (the
      // save itself remounts the plugin, and the section can go mid-request).
      const alive = React.useRef(true)
      React.useEffect(
        () => () => {
          alive.current = false
        },
        [],
      )
      async function read(options = {}) {
        const silent = options.silent === true
        if (!silent) setReadState({ state: 'loading', message: '' })
        try {
          const value = await settingsPost({ action: 'read' })
          if (!alive.current) return
          const fields = Array.isArray(value?.fields) ? value.fields : null
          if (fields === null) {
            setReadState({
              state: 'error',
              message: t(
                '配置接口返回的数据无法识别。',
                'The settings response has an unrecognized shape.',
              ),
            })
            return
          }
          const nextDraft = settingsDraftOf(fields, value.values)
          setPayload({
            fields,
            writable: value.writable !== false,
            reason: String(value.reason ?? ''),
            message: typeof value.message === 'string' ? value.message : '',
            readError: typeof value.readError === 'string' ? value.readError : '',
            // The base a save is built on: the wire's normalized config, so a field
            // the host hides from the form (enabled) survives the write untouched.
            values: settingsClone(value.values) ?? {},
          })
          setDraft(nextDraft)
          setBaseline(nextDraft)
          setReadState({ state: 'ready', message: '' })
          if (!silent) setSaveState(null)
        } catch (cause) {
          if (!alive.current) return
          setReadState({
            state: 'error',
            message: String(cause?.message ?? t('未知错误', 'Unknown error')),
          })
        }
      }
      React.useEffect(() => {
        void read()
      }, [])
      // One poll loop per scheduled write. It polls until the host answers applied /
      // failed or the 20 s budget runs out; a transient fetch failure is tolerated
      // because the plugin is remounting and its route 404s for a moment.
      React.useEffect(() => {
        if (attempt === null) return undefined
        let disposed = false
        let timer = null
        let waited = 0
        const giveUp = () => {
          if (disposed) return
          setSaveState({
            tone: 'error',
            text: t(
              '未收到插件重载响应。请重启 DSH，或运行 mem_admin(action="diagnostics") 排查。',
              'No reload response arrived. Restart DSH, or run mem_admin(action="diagnostics") to inspect.',
            ),
          })
          setAttempt(null)
        }
        const schedule = () => {
          if (disposed) return
          waited += SETTINGS_POLL_MS
          if (waited >= SETTINGS_POLL_TIMEOUT_MS) {
            giveUp()
            return
          }
          timer = setTimeout(tick, SETTINGS_POLL_MS)
        }
        const tick = async () => {
          if (disposed) return
          try {
            const value = await settingsPost({ action: 'status', attempt })
            if (disposed) return
            // The route writes `state`; `status` is the name an older build used, kept
            // as a fallback so a page left open across the upgrade still resolves.
            const state = String(value?.state ?? value?.status ?? 'pending')
            if (state === 'failed') {
              setSaveState({
                tone: 'error',
                text: String(value?.message ?? t('插件重载失败。', 'The plugin failed to reload.')),
              })
              setAttempt(null)
              return
            }
            if (state === 'applied') {
              setSaveState({
                tone: 'ok',
                text: t('已保存，插件已重载。', 'Saved; the plugin has reloaded.'),
              })
              setAttempt(null)
              // The values the page shows must be the ones the remounted plugin now
              // runs with, not the draft that was sent.
              void read({ silent: true })
              return
            }
          } catch {
            // The route can be briefly absent while the plugin remounts; keep asking
            // until the timeout says it never came back.
          }
          schedule()
        }
        timer = setTimeout(tick, SETTINGS_POLL_MS)
        return () => {
          disposed = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [attempt])

      const dirty = Object.keys(draft).some((path) => !Object.is(draft[path], baseline[path]))
      const saving = saveState?.tone === 'pending'
      const busy = attempt !== null || saving
      // The host says this page cannot write the row: an explicit non-writable answer,
      // or a stored config the read could not verify (config-invalid / degraded read).
      // Save and reset are not offered at all then — a disabled control that can never
      // succeed is worse than no control, and saving blind would replace the row (I1).
      const readOnly = payload !== null && (!payload.writable || payload.readError !== '')
      const fieldErrors = {}
      for (const field of payload?.fields ?? []) {
        const path = String(field?.path ?? '')
        const error = settingsFieldError(field, draft[path])
        if (error !== null) fieldErrors[path] = error
      }
      const pairBroken = payload === null ? false : settingsRoutePairBroken(payload.fields, draft)
      const invalid = Object.keys(fieldErrors).length > 0 || pairBroken
      const saveDisabled = payload === null || readOnly || invalid || !dirty || busy
      const update = (path, value) => setDraft((current) => ({ ...current, [path]: value }))

      async function save() {
        if (payload === null || readOnly || invalid || busy) return
        setSaveState({ tone: 'pending', text: t('正在保存…', 'Saving…') })
        try {
          const values = settingsValuesOf(payload.fields, draft, payload.values)
          const value = await settingsPost({ action: 'save', values })
          if (!alive.current) return
          const scheduled = value?.attempt ?? null
          if (scheduled === null) {
            setSaveState({
              tone: 'error',
              text: t('保存请求未被受理。', 'The save request was not accepted.'),
            })
            return
          }
          setAttempt(scheduled)
        } catch (cause) {
          if (!alive.current) return
          setSaveState({
            tone: 'error',
            text: String(cause?.message ?? t('保存失败。', 'Saving failed.')),
          })
        }
      }

      const resetDefaults = () => {
        if (payload === null) return
        setDraft(settingsDefaultsDraft(payload.fields, payload.defaults, payload.values))
        setSaveState(null)
      }

      const sectionStyle = SETTINGS_STYLE.section
      const label = t('插件配置', 'Plugin settings')
      if (readState.state === 'loading')
        return h(
          'div',
          { style: sectionStyle, 'aria-label': label },
          h('p', { style: SETTINGS_STYLE.hint }, t('正在读取配置…', 'Loading configuration…')),
        )
      if (readState.state === 'error')
        return h(
          'div',
          { style: sectionStyle, 'aria-label': label },
          h(
            'p',
            { style: SETTINGS_STYLE.error },
            t('无法读取配置：', 'Could not read the configuration: ') + readState.message,
          ),
          h(
            'button',
            { type: 'button', style: SETTINGS_STYLE.button, onClick: () => void read() },
            t('重试', 'Retry'),
          ),
        )
      const fields = payload?.fields ?? []
      const fieldId = (path) => 'obsidian-mem-setting-' + String(path).replace(/\./gu, '-')
      const renderField = (field) => {
        const path = String(field?.path ?? '')
        const kind = settingsKindOf(field)
        const value = draft[path]
        const id = fieldId(path)
        const shared = { id, disabled: readOnly }
        let control
        if (kind === 'boolean') {
          const on = value === true
          control = h(
            'button',
            {
              ...shared,
              type: 'button',
              role: 'switch',
              'aria-checked': on,
              'aria-label': settingsLabel(path),
              style: {
                ...SETTINGS_STYLE.switchTrack,
                ...(on ? SETTINGS_STYLE.switchTrackOn : {}),
                ...(readOnly ? SETTINGS_STYLE.disabled : {}),
              },
              onClick: () => update(path, !on),
            },
            h('span', {
              key: 'knob',
              'aria-hidden': 'true',
              style: {
                ...SETTINGS_STYLE.switchKnob,
                ...(on ? SETTINGS_STYLE.switchKnobOn : {}),
              },
            }),
          )
        } else if (kind === 'enum')
          control = h(
            'select',
            {
              ...shared,
              style: SETTINGS_STYLE.control,
              value: String(value ?? ''),
              onChange: (event) => update(path, event.target.value),
            },
            (Array.isArray(field.enum) ? field.enum : []).map((option) =>
              h(
                'option',
                { key: String(option), value: String(option) },
                settingsEnumLabel(option),
              ),
            ),
          )
        else if (kind === 'integer' || kind === 'number')
          control = h('input', {
            ...shared,
            type: 'number',
            style: SETTINGS_STYLE.control,
            value: value ?? '',
            step: kind === 'integer' ? 1 : 'any',
            ...(typeof field.min === 'number' ? { min: field.min } : {}),
            ...(typeof field.max === 'number' ? { max: field.max } : {}),
            onChange: (event) => update(path, event.target.value),
          })
        else if (kind === 'stringArray')
          control = h('textarea', {
            ...shared,
            style: { ...SETTINGS_STYLE.control, ...SETTINGS_STYLE.area },
            rows: 4,
            value: value ?? '',
            onChange: (event) => update(path, event.target.value),
          })
        else
          control = h('input', {
            ...shared,
            type: 'text',
            style: SETTINGS_STYLE.control,
            value: value ?? '',
            onChange: (event) => update(path, event.target.value),
          })
        const hint = settingsDefaultHint(field)
        const description = settingsHint(path)
        const error = fieldErrors[path]
        return h(
          'div',
          { key: path, style: SETTINGS_STYLE.row },
          h('label', { htmlFor: id, style: SETTINGS_STYLE.label }, settingsLabel(path)),
          h(
            'div',
            { style: SETTINGS_STYLE.fieldCell },
            control,
            description === null ? null : h('span', { style: SETTINGS_STYLE.hint }, description),
            hint === null
              ? null
              : h('span', { style: SETTINGS_STYLE.defaultHint }, t('默认：', 'Default: ') + hint),
            error === undefined
              ? null
              : h('p', { style: SETTINGS_STYLE.fieldError, role: 'alert' }, error),
          ),
        )
      }
      const groups = SETTINGS_GROUP_ORDER.map((id) => ({
        id,
        title: SETTINGS_GROUPS[id].title,
        fields: fields.filter((field) => settingsGroupOf(String(field?.path ?? '')) === id),
      })).filter((group) => group.fields.length > 0)
      const saveToneStyle =
        saveState?.tone === 'error'
          ? SETTINGS_STYLE.error
          : saveState?.tone === 'ok'
            ? SETTINGS_STYLE.success
            : SETTINGS_STYLE.hint
      return h(
        'div',
        { style: sectionStyle, 'aria-label': label },
        readOnly ? h('p', { style: SETTINGS_STYLE.notice }, settingsReadOnlyNotice(payload)) : null,
        groups.map((group) =>
          h(
            'section',
            {
              key: group.id,
              style: SETTINGS_STYLE.group,
              'aria-label': t(group.title[0], group.title[1]),
            },
            h('h3', { style: SETTINGS_STYLE.groupTitle }, t(group.title[0], group.title[1])),
            SETTINGS_GROUP_HINTS[group.id] === undefined
              ? null
              : h(
                  'p',
                  { style: SETTINGS_STYLE.groupHint },
                  t(SETTINGS_GROUP_HINTS[group.id][0], SETTINGS_GROUP_HINTS[group.id][1]),
                ),
            group.fields.map(renderField),
            group.id === 'distill' && pairBroken
              ? h(
                  'p',
                  { style: SETTINGS_STYLE.fieldError, role: 'alert' },
                  t(
                    'distill.provider 与 distill.model 需要同时填写或同时留空。',
                    'distill.provider and distill.model must be set together or left empty.',
                  ),
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: SETTINGS_STYLE.actions },
          readOnly
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  style: SETTINGS_STYLE.button,
                  disabled: busy,
                  onClick: resetDefaults,
                },
                t('恢复默认', 'Reset to defaults'),
              ),
          h(
            'button',
            {
              type: 'button',
              style: SETTINGS_STYLE.button,
              disabled: readState.state !== 'ready',
              onClick: () => void read(),
            },
            t('刷新', 'Refresh'),
          ),
          // Save is never offered when the host says this page cannot write the row.
          readOnly
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  style: saveDisabled
                    ? { ...SETTINGS_STYLE.primary, ...SETTINGS_STYLE.disabled }
                    : SETTINGS_STYLE.primary,
                  disabled: saveDisabled,
                  onClick: () => void save(),
                },
                t('保存', 'Save'),
              ),
        ),
        saveState === null
          ? null
          : h('p', { role: 'status', 'aria-live': 'polite', style: saveToneStyle }, saveState.text),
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
                  strokeWidth: 1.7,
                },
                h('path', { d: 'M6 9v6M8.6 7.5l6.8 4M8.6 16.5l6.8-4' }),
                ...[
                  [6, 6],
                  [6, 18],
                  [18, 12],
                ].map(([cx, cy]) => h('circle', { key: cx + ':' + cy, cx, cy, r: 3 })),
              ),
            order: 35,
            single: true,
            component: (props) =>
              h(MemoryPanel, { sessionId: props.scope?.sessionId, visible: props.visible }),
          }),
        )
        // DSH's Plugins page renders a bundle's 配置 section when the bundle claims
        // the seat. Both injects are optional on purpose: a host without `slots`
        // (or without this seat) never runs the callback, so an older host loads
        // this plugin exactly as before instead of waiting on a service it lacks.
        // The API is feature-detected too: a ctx with no `inject` at all (an older
        // host, a minimal consumer harness) must still load the memory tab, with the
        // settings seat simply absent. The settings feature may never break the
        // plugin's primary surface on a host that predates it.
        if (typeof ctx.inject === 'function') {
          ctx.inject(['slots'], (scoped) => {
            scoped.slots.inject('plugins.bundle.config', () =>
              scoped.slots.register(
                { name: 'plugins.bundle.config', key: PACKAGE_NAME },
                (owner) => (owner?.view === 'summary' ? settingsSummary() : h(SettingsSection, {})),
              ),
            )
          })
        }
      },
    }
  },
})
