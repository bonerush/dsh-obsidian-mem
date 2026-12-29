// The shell removes data-stage on the graph tab. Scope every new selector to
// these surfaces so Obsidian's canvas, surrounding controls and palette retain
// the original layout, even when switching between a search and the graph.
const sheet = `
:where(.mem-panel[data-stage],.mem-options) {
  --ink:var(--dsw-alias-label-primary);
  --sub:var(--dsw-alias-label-secondary);
  --muted:var(--dsw-alias-label-tertiary);
  --paper:var(--dsw-alias-bg-base);
  --wash:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 86%,var(--paper));
  --line:color-mix(in srgb,var(--dsw-alias-border-l1) 82%,var(--paper));
  --quiet:color-mix(in srgb,var(--ink) 5%,var(--paper));
  --primary:var(--dsw-alias-brand-primary);
  --blue:color-mix(in srgb,#285af4 84%,var(--primary));
  --tint:color-mix(in srgb,var(--primary) 9%,var(--paper));
  --panel-shadow:0 2px 3px #1c2d4c06,0 6px 16px #182a4705;
  --tight:-.024em;
  --ui:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",system-ui,sans-serif;
  --gutter:clamp(14px,3cqi,32px);
  --pad:clamp(16px,2.4cqi,24px);
  --soft:14px;
  --ease:160ms cubic-bezier(.2,.8,.25,1);
  font-variant-numeric:tabular-nums;
  -webkit-font-smoothing:antialiased;
}
.mem-panel[data-stage] {
  container-name:studio;
  background:var(--wash);
  font:400 14px/1.55 var(--ui);
  color:var(--ink);
  --measure:1120px;
}
.mem-panel[data-stage]::before {display:none}
.mem-panel[data-stage] :focus-visible, .mem-options :focus-visible {outline:2px solid var(--primary);outline-offset:3px}
.mem-panel[data-stage] :is(button,input,select),.mem-options :is(button,input,select) {font-family:var(--ui)}
.mem-panel[data-stage] button {transition:background-color var(--ease),box-shadow var(--ease),color var(--ease),transform var(--ease)}
.mem-panel[data-stage] button:enabled:active {transform:scale(.982)}
.mem-panel[data-stage] .mem-view {padding:6px var(--gutter) 46px;scrollbar-gutter:stable both-edges}
.mem-panel[data-stage] .mem-ledger {width:min(100%,var(--measure));margin-inline:auto;gap:16px}
.mem-panel[data-stage] .mem-view:focus-visible {outline-offset:-3px}
.mem-panel[data-stage]>.mem-tabbar,.mem-panel[data-stage]>.mem-searchbar {
  padding:0; width:min(calc(100% - 2 * var(--gutter)),var(--measure)); margin-inline:auto;
  align-items:center; background:none; border:none; box-sizing:border-box;
}
.mem-panel[data-stage]>.mem-tabbar {min-height:68px}
.mem-panel[data-stage] .mem-tabs {gap:4px;align-items:center}
.mem-panel[data-stage] .mem-tab {
  border:1px solid transparent; padding-inline:15px; margin:0; background:transparent;
  gap:7px; color:var(--sub); border-radius:10px; height:36px; font:550 14px/1 var(--ui);
}
.mem-panel[data-stage] .mem-tab::after {display:none}
.mem-panel[data-stage=search] .mem-tabs .mem-tab[aria-selected=true] {background:none;border-color:transparent;box-shadow:none;color:var(--sub)}
.mem-panel[data-stage=search] .mem-tabs .mem-tab[aria-selected=true]:hover {background:var(--quiet);color:var(--ink)}
.mem-panel[data-stage] .mem-tab:hover {color:var(--ink);background:var(--quiet)}
.mem-panel[data-stage] .mem-tab[aria-selected=true] {
  color:var(--primary); border-color:var(--line); background:var(--paper);
  box-shadow:0 1px 2px #18294c0a,0 3px 8px #14244606;
}
.mem-panel[data-stage] .mem-tabbar-meta {gap:8px; padding:0}
.mem-panel[data-stage] .mem-clock {font:450 12px/1.3 var(--ui);color:var(--sub)}
.mem-panel[data-stage] :is(.mem-refresh,.mem-locale) {width:32px;height:32px;border-radius:8px;color:var(--sub)}
.mem-panel[data-stage] :is(.mem-refresh,.mem-locale):hover {background:var(--quiet);color:var(--primary)}
.mem-panel[data-stage]>.mem-searchbar {
  gap:6px; margin-bottom:13px; padding:4px; background:var(--paper); border:1px solid var(--line);
  border-radius:13px; box-shadow:0 1px 3px #18294c05; transition:border-color var(--ease),box-shadow var(--ease);
}
.mem-panel[data-stage]>.mem-searchbar:focus-within {border-color:var(--primary);box-shadow:0 0 0 3px var(--tint)}
.mem-panel[data-stage] .mem-search-field {height:32px;border:0;outline:none;box-shadow:none;background:none;padding:0 4px 0 8px}
.mem-panel[data-stage] .mem-search-input {font:400 14px/1.5 var(--ui);background:none;outline:0}
.mem-panel[data-stage] .mem-search-submit,.mem-panel[data-stage] .area-primary {
  display:inline-flex;align-items:center;justify-content:center;gap:7px;white-space:nowrap;cursor:pointer;
  border:1px solid #194cf1; border-radius:9px; height:32px; padding:0 14px;
  background:#285af4; color:white; font:550 13px/1 var(--ui);
  box-shadow:inset 0 1px #ffffff38,0 2px 5px #1e45b31c;
}
.mem-panel[data-stage] :is(.mem-search-submit,.area-primary):hover {background:#194be0;box-shadow:0 3px 8px #134bea32}
@container studio (min-width:860px){
  .mem-panel[data-stage]>.mem-searchbar {
    position:absolute;inset-block-start:13px;
    inset-inline-end:calc(max(var(--gutter), (100% - var(--measure)) / 2) + 206px);
    width:clamp(244px,calc(100% - 2 * var(--gutter) - 566px),414px);
  }
}
.mem-panel[data-stage] :is(.area-root,.area-card,.area-identity,.area-check,.area-plot) {display:flex;flex-direction:column}
.mem-panel[data-stage] .area-root {gap:18px}
.mem-panel[data-stage] .area-hero,.mem-panel[data-stage] .area-card-head,.mem-panel[data-stage] .area-check-title {
  display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
}
.mem-panel[data-stage] .area-hero {padding:9px 0 6px;gap:16px}
.mem-panel[data-stage] .area-identity {gap:6px;flex:1 1 220px}
.mem-panel[data-stage] .area-hero .mem-action {height:36px;background:var(--paper);border:1px solid var(--line);border-radius:10px;padding-inline:14px;box-shadow:var(--panel-shadow);color:var(--ink)}
.mem-panel[data-stage] .area-hero .mem-action:hover {border-color:var(--primary);color:var(--primary)}
.mem-panel[data-stage] :is(.area-title,.area-scope,.area-scope span,.area-heading,.area-focus h3,.area-segments,.area-state,.area-clear,.area-flag,.area-total,.area-more,.area-restricted) {
  display:flex;align-items:center;gap:8px
}
.mem-panel[data-stage] .area-title {gap:12px;flex-wrap:wrap}
.mem-panel[data-stage] .area-title h1,.mem-panel[data-stage] .area-heading,.mem-panel[data-stage] .area-focus h3 {margin:0;overflow-wrap:anywhere}
.mem-panel[data-stage] .area-title h1 {font:670 clamp(24px,3.3cqi,33px)/1.25 var(--ui);letter-spacing:-.035em}
.mem-panel[data-stage] .area-flag {font:550 12px/1.7 var(--ui);color:var(--primary);background:var(--tint);border-radius:7px;padding:2px 8px}
.mem-panel[data-stage] .area-scope {flex-wrap:wrap;gap:4px 18px;font-size:13px;color:var(--sub)}
.mem-panel[data-stage] .area-scope span {gap:6px}
.mem-panel[data-stage] .area-grid {display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr);gap:18px}
.mem-panel[data-stage] :is(.area-card,.mem-block,.mem-results,.studio-filters,.studio-workspace) {
  box-shadow:var(--panel-shadow);background:var(--paper);border:1px solid var(--line);border-radius:var(--soft);
  padding:var(--pad);margin:0;overflow-wrap:anywhere;
}
.mem-panel[data-stage] .area-card {gap:17px}
.mem-panel[data-stage] .area-heading,.mem-panel[data-stage] .mem-section-head h2 {
  font:630 17px/1.45 var(--ui);letter-spacing:var(--tight);color:var(--ink)
}
.mem-panel[data-stage] .area-count {background:var(--quiet);font:550 12px/1.7 var(--ui);color:var(--sub);padding:0 7px;border-radius:6px;letter-spacing:0}
.mem-panel[data-stage] .area-segments {gap:2px;background:var(--quiet);border-radius:9px;padding:3px}
.mem-panel[data-stage] .area-segments button {
  background:transparent;border:1px solid transparent;font:550 12px/1.25 var(--ui);color:var(--sub);
  border-radius:7px;cursor:pointer;padding:6px 12px;
}
.mem-panel[data-stage] .area-segments button:hover {color:var(--ink)}
.mem-panel[data-stage] .area-segments button[aria-pressed=true] {
  background:var(--paper);border-color:var(--line);box-shadow:0 1px 3px #15213e12;color:var(--ink);
}
.mem-panel[data-stage] .area-muted {font:400 13px/1.6 var(--ui);color:var(--sub);margin:0}
.mem-panel[data-stage] .area-figures {display:flex;align-items:stretch;flex-direction:column;gap:16px;flex:1}
.mem-panel[data-stage] .area-total {align-items:baseline;gap:12px}
.mem-panel[data-stage] .area-total strong {font:630 43px/1 var(--ui);letter-spacing:-.045em}
.mem-panel[data-stage] .area-plot {gap:3px;flex:1;justify-content:center}
.mem-panel[data-stage] [data-tone] {--tone:#3972ff}
.mem-panel[data-stage] [data-tone=decision] {--tone:#09b494}
.mem-panel[data-stage] :is([data-tone=convention],[data-tone=ancestor]) {--tone:#9461ef}
.mem-panel[data-stage] [data-tone=gotcha] {--tone:#ff893d}
.mem-panel[data-stage] [data-tone=glossary] {--tone:#d7598c}
.mem-panel[data-stage] .area-bar {
  display:grid;grid-template-columns:88px minmax(24px,1fr) 5ch 3ch;
  align-items:center;gap:12px;padding:8px 4px;border:0;margin:0;
  background:none;border-radius:8px;cursor:pointer;text-align:start;font:500 13px/1.45 var(--ui);
}
.mem-panel[data-stage] .area-bar:is(:hover,[aria-pressed=true]) {background:var(--tint);color:var(--primary)}
.mem-panel[data-stage] .area-bar[aria-pressed=true] .area-bar-label::after {content:" ✓";font-size:11px}
.mem-panel[data-stage] .area-dots {
  height:16px;display:block;background:color-mix(in srgb,var(--ink) 10%,var(--paper));overflow:hidden;
  mask-image:radial-gradient(circle at center,#000 2.65px,transparent 3.15px);
  mask-size:8px 8px;mask-repeat:round;
}
.mem-panel[data-stage] .area-dots span {display:block;background:var(--tone);height:100%;transition:width .35s ease}
.mem-panel[data-stage] .area-rate {white-space:nowrap;text-align:end;color:var(--sub);font-size:12px;font-variant-numeric:tabular-nums}
.mem-panel[data-stage] .area-figures>.area-muted {font-size:12px}
.mem-panel[data-stage] .area-num {text-align:end;font-weight:650;font-variant-numeric:tabular-nums}
.mem-panel[data-stage] .area-blank {display:grid;place-items:center;text-align:center;gap:12px;color:var(--sub);padding:36px 8px;margin:auto}
.mem-panel[data-stage] .area-focus,.mem-panel[data-stage] .area-check {border-top:1px solid var(--line);padding-top:14px}
.mem-panel[data-stage] .area-focus h3 {font:550 13px/1.5 var(--ui);color:var(--sub)}
.mem-panel[data-stage] .area-focus svg,.mem-panel[data-stage] .area-check svg {color:var(--primary)}
.mem-panel[data-stage] .area-focus ul,.mem-panel[data-stage] .area-index ol {list-style:none;padding:0;margin:0}
.mem-panel[data-stage] .area-focus li {line-height:1.55;margin:6px 0 0 24px}
.mem-panel[data-stage] .area-work,.mem-panel[data-stage] .area-health {gap:14px}
.mem-panel[data-stage] .area-index {gap:0;padding-block-end:8px}
.mem-panel[data-stage] .area-index>.area-card-head {padding-bottom:17px}
.mem-panel[data-stage] .area-record {
  display:grid;grid-template-columns:minmax(0,1fr) minmax(60px,15%) minmax(80px,15%) 100px;
  border-top:1px solid var(--line);align-items:center;column-gap:12px;
  min-height:56px;font-size:13px;color:var(--sub);
}
.mem-panel[data-stage] .area-record time,.mem-panel[data-stage] .area-undated {justify-self:end;font-variant-numeric:tabular-nums}
.mem-panel[data-stage] .area-record-open {
  border:0;background:none;text-align:start;cursor:pointer;display:flex;
  align-items:center;gap:12px;inline-size:fit-content;padding:9px 0;max-width:100%;color:var(--ink);
}
.mem-panel[data-stage] .area-record-name {font:520 14px/1.55 var(--ui);overflow-wrap:anywhere}
.mem-panel[data-stage] .area-record-open>svg {opacity:0;color:var(--primary);flex:none}
.mem-panel[data-stage] .area-record-open:is(:hover,:focus-visible)>svg {opacity:1}
.mem-panel[data-stage] .area-record-open:hover {color:var(--primary)}
.mem-panel[data-stage] .area-glyph {
  display:grid;place-items:center;flex:none;width:30px;height:30px;border-radius:8px;
  color:color-mix(in srgb,var(--tone) 74%,var(--ink));
  background:color-mix(in srgb,var(--tone) 11%,var(--paper))
}
.mem-panel[data-stage] .area-check {gap:5px}
.mem-panel[data-stage] .area-check-title strong {flex:1}
.mem-panel[data-stage] .area-check p {margin-left:27px}
.mem-panel[data-stage] .area-check-title .area-state {font-size:13px;font-weight:550;color:var(--primary)}
.mem-panel[data-stage] .area-restricted {align-items:flex-start;font-size:13px;color:var(--sub);padding:12px;background:var(--wash);border-radius:10px}
.mem-panel[data-stage] .area-restricted svg {flex:none}
.mem-panel[data-stage] .area-quality {display:flex;align-items:center;justify-content:center;gap:clamp(14px,3cqi,30px);flex:1}
.mem-panel[data-stage] .area-tally {display:grid;gap:5px;max-width:18ch}
.mem-panel[data-stage] .area-tally strong {font:620 23px/1.3 var(--ui);letter-spacing:var(--tight)}
.mem-panel[data-stage] .area-ring {display:grid;place-items:center;position:relative;flex:none;width:clamp(100px,26cqi,136px);aspect-ratio:1}
.mem-panel[data-stage] .area-ring svg {position:absolute;inset:0;transform:rotate(-90deg);fill:none;stroke-width:10;stroke:var(--quiet)}
.mem-panel[data-stage] .area-ring circle+circle {stroke:var(--blue);transition:stroke-dasharray .3s ease}
.mem-panel[data-stage] .area-ring strong {font-size:22px;letter-spacing:var(--tight)}
.mem-panel[data-stage] .area-choices {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.mem-panel[data-stage] .area-date-filter {
 display:flex;align-items:center;justify-content:space-between;gap:6px;text-align:start;cursor:pointer;
 background:var(--wash);color:var(--sub);border:1px solid var(--line);border-radius:10px;
 padding:10px 12px;font:500 13px/1.5 var(--ui);
}
.mem-panel[data-stage] .area-date-filter:disabled {cursor:default}
.mem-panel[data-stage] .area-date-filter:enabled:is(:hover,[aria-pressed=true]) {background:var(--tint);color:var(--primary);border-color:var(--primary)}
.mem-panel[data-stage] .area-date-filter strong {font-size:16px;flex:none}
.mem-panel[data-stage] .area-date-filter .area-key {overflow-wrap:anywhere}
.mem-panel[data-stage] .studio-workspace>p {padding-block:9px;border-top:1px solid var(--line)}
.mem-panel[data-stage] .studio-workspace>p::before {content:'↳';margin-inline-end:10px;color:var(--primary)}
.mem-panel[data-stage] .area-more,.mem-panel[data-stage] .area-clear {
  padding:7px 12px;border-radius:10px;background:var(--tint);color:var(--primary);cursor:pointer;border:0;font-weight:550;font-size:13px;
}
.mem-panel[data-stage] .area-more {margin:10px auto}
.mem-panel[data-stage] .area-clear {padding:5px 10px}
.mem-panel[data-stage] .studio-workspace {display:grid;gap:10px}
.mem-panel[data-stage] .studio-workspace p {margin:0;white-space:pre-wrap}
.mem-panel[data-stage] .studio-workspace .mem-actions {justify-content:flex-start}
.mem-panel[data-stage] .studio-workspace .mem-actions:empty {display:none}
.mem-panel[data-stage] :is(.mem-notice,.mem-skeleton) {margin-top:4px;border-radius:12px;padding:18px;gap:12px;flex-wrap:wrap}
.mem-panel[data-stage] .mem-notice.is-empty {padding:32px var(--pad);font-size:14px;color:var(--sub);background:var(--paper);border:1px dashed var(--line)}
.mem-panel[data-stage] .mem-block {width:100%;min-width:0}
.mem-panel[data-stage] .mem-section-head {border:0;margin:0;padding:0 0 12px}
.mem-panel[data-stage] :is(.mem-facts,.mem-timeline,.mem-event,.mem-review,.mem-md,.mem-row) {font:400 13px/1.6 var(--ui)}
.mem-panel[data-stage] :is(.mem-kpiline,.mem-summary,.mem-figures,.mem-gauges) {border-radius:12px;background:var(--line)}
.mem-panel[data-stage] :is(.mem-figure,.mem-gauge,.mem-kpi) {background:var(--paper);padding:16px 10px}
.mem-panel[data-stage] :is(.mem-figure-value,.mem-kpi-value) {font:650 clamp(23px,3.2cqi,30px)/1.3 var(--ui);letter-spacing:var(--tight)}
.mem-panel[data-stage] :is(.mem-figure-key,.mem-kpi-label,.mem-meta,.mem-label,.mem-gauge-label,.mem-section-meta,.mem-bar-name,.mem-row-time) {font:450 12px/1.5 var(--ui);color:var(--sub)}
.mem-panel[data-stage] .mem-heat-frame {max-width:100%}
.mem-panel[data-stage] .mem-heat-cell[data-read] {outline:2px solid var(--primary);outline-offset:-1px}
.mem-panel[data-stage] .mem-heat-legend {flex-wrap:wrap}
.mem-panel[data-stage] .mem-treemap-tile {border-radius:7px;padding:7px}
.mem-panel[data-stage] .mem-treemap-tile.is-minor {padding:0}
.mem-panel[data-stage] .mem-treemap-tile.is-rank0 {background:#2854d5;color:#fff}
.mem-panel[data-stage] .mem-treemap-tile.is-rank1 {background:color-mix(in srgb,var(--primary) 32%,var(--paper))}
.mem-panel[data-stage] .mem-treemap-tile.is-rank2 {background:color-mix(in srgb,var(--primary) 23%,var(--paper))}
.mem-panel[data-stage] .mem-treemap-tile.is-rank3 {background:color-mix(in srgb,var(--primary) 17%,var(--paper))}
.mem-panel[data-stage] .mem-treemap-tile.is-rank4 {background:color-mix(in srgb,var(--primary) 12%,var(--paper))}
.mem-panel[data-stage] .mem-treemap-tile.is-rank5 {background:var(--quiet)}
.mem-panel[data-stage] .mem-treemap-tile .mem-treemap-value {opacity:1;color:inherit}
.mem-panel[data-stage] .mem-treemap-tile.is-rank0 .mem-treemap-value {opacity:1;color:#fff}
.mem-panel[data-stage] .mem-heat-scroll {width:100%;max-width:100%}
.mem-panel[data-stage] .mem-block:has(.mem-kpiline) {padding:0}
.mem-panel[data-stage] .mem-kpiline {background:var(--paper);display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:0;border:0;margin:0}
.mem-panel[data-stage] .mem-kpiline .mem-kpi {border-radius:0;min-height:112px;gap:6px;align-items:flex-start;padding:18px var(--pad)}
.mem-panel[data-stage] .mem-kpi:not(:first-child) {box-shadow:inset 1px 0 var(--line)}
.mem-panel[data-stage] .mem-kpiline button:hover {background:var(--tint)!important}
.mem-panel[data-stage] .mem-kpi-spark {max-width:100%}
.mem-panel[data-stage] .mem-kpi:focus-visible {outline-offset:-3px}
.mem-panel[data-stage] .mem-flow {gap:12px}
.mem-panel[data-stage] .mem-flow-svg {margin-inline:auto}
.mem-panel[data-stage] .mem-viewhead {align-items:center;flex-wrap:wrap;margin:0;padding:8px 0;border:0;gap:10px}
.mem-panel[data-stage] .mem-viewhead-title {font:650 23px/1.35 var(--ui);letter-spacing:var(--tight)}
.mem-panel[data-stage] :is(.mem-btn,.mem-action,.mem-sheet-cancel,.mem-sheet-confirm) {border-radius:9px;min-height:34px;font:550 13px/1.3 var(--ui)}
.mem-panel[data-stage] .mem-btn:not(.mem-btn-primary) {background:var(--paper)}
.mem-panel[data-stage] .mem-action {color:var(--primary);padding-inline:10px}
.mem-panel[data-stage] .mem-action:hover {background:var(--tint)}
.mem-panel[data-stage] .mem-sheet {align-items:center;justify-content:center;padding:var(--gutter);backdrop-filter:blur(3px)}
.mem-panel[data-stage] .mem-sheet-panel {width:min(540px,100%);border:1px solid var(--line);border-radius:18px;padding:var(--pad);box-shadow:0 18px 90px #08102136}
.mem-panel[data-stage] .mem-sheet-body {min-height:0}
.mem-panel[data-stage] .mem-sheet-title {font:630 18px/1.4 var(--ui)}
.mem-panel[data-stage] .mem-sheet-actions {gap:8px}
.mem-panel[data-stage] .studio-filters {display:grid;gap:14px}
.mem-panel[data-stage] .mem-filter {padding:0;grid-template-columns:minmax(54px,auto) minmax(0,1fr);align-items:baseline;gap:14px}
.mem-panel[data-stage] .mem-filter-label {font:550 13px/1.5 var(--ui);color:var(--sub)}
.mem-panel[data-stage] .mem-filter-options {gap:7px}
.mem-panel[data-stage] .mem-filter-option {
  position:relative;gap:6px;border:1px solid var(--line);border-radius:999px;box-shadow:0 1px 3px #13213b08;
  font:500 13px/1.35 var(--ui);background:var(--paper);padding:7px 12px;min-height:33px;
  color:var(--ink);white-space:normal;overflow-wrap:anywhere;
}
.mem-panel[data-stage] .mem-filter-option::before {
  content:"";width:12px;height:12px;flex:none;opacity:.82;
  background:linear-gradient(currentColor 0 0) 50% 50%/10px 1.5px no-repeat,linear-gradient(currentColor 0 0) 50% 50%/1.5px 10px no-repeat;
  transition:transform var(--ease);
}
.mem-panel[data-stage] .mem-filter-option[aria-pressed=true]::before {
  transform:rotate(45deg);background:linear-gradient(currentColor 0 0) 4px 0/2px 12px no-repeat,linear-gradient(currentColor 0 0) 0 10px/6px 2px no-repeat;
}
.mem-panel[data-stage] .mem-filter-option:hover {border-color:var(--primary);color:var(--primary)}
.mem-panel[data-stage] .mem-filter-option[aria-pressed=true] {
  background:#285af4;color:white;border-color:#2352e0;box-shadow:inset 0 1px #fff3,0 2px 5px #214cf329;
}
.mem-panel[data-stage] .mem-results {padding-block:0;counter-reset:matches}
.mem-panel[data-stage] .mem-result {position:relative;padding:20px 0 20px 44px;border-color:var(--line);counter-increment:matches}
.mem-panel[data-stage] .mem-result::before {
  content:counter(matches,decimal-leading-zero);position:absolute;left:0;top:21px;
  font:500 12px/2 ui-monospace,monospace;color:var(--sub);
}
.mem-panel[data-stage] .mem-result-main {overflow:visible}
.mem-panel[data-stage] .mem-result-head {align-items:center;gap:6px 12px}
.mem-panel[data-stage] .mem-result-title {font:610 16px/1.5 var(--ui);color:var(--ink);white-space:normal;overflow-wrap:anywhere}
.mem-panel[data-stage] .mem-result-path {color:var(--sub);font:400 12px/1.7 ui-monospace,monospace;margin:4px 0;white-space:normal;overflow-wrap:anywhere}
.mem-panel[data-stage] .mem-snippet {margin:9px 0;font:400 14px/1.75 var(--ui);color:var(--ink)}
.mem-panel[data-stage] .mem-snippet mark {color:var(--primary);background:var(--tint);padding:2px;border-radius:4px}
.mem-panel[data-stage] .mem-chip {
  border:0;border-radius:6px;background:var(--wash);font:500 12px/1.6 var(--ui);
  padding:2px 7px;color:var(--sub);white-space:normal;overflow-wrap:anywhere;
}
.mem-panel[data-stage] .mem-result-head .mem-chip:first-child {background:var(--tint);color:var(--primary)}
.mem-panel[data-stage] .mem-result details {font-size:12px;color:var(--sub);margin-top:8px}
.mem-panel[data-stage] .mem-result summary {cursor:pointer;padding:4px 0;width:fit-content}
.mem-panel[data-stage] .mem-result details[open] summary {margin-bottom:4px}
.mem-panel[data-stage] .mem-more {gap:14px;align-items:center}
.mem-panel[data-stage] .mem-results+.mem-meta {align-self:center}
@container studio (min-width:880px) {
  .mem-panel[data-stage] .mem-ledger[data-deck] {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}
  .mem-panel[data-stage] .mem-ledger[data-deck=overview] {grid-template-columns:minmax(0,1.95fr) minmax(0,1fr);align-items:stretch}
  .mem-panel[data-stage] .mem-ledger[data-deck]>:not(.mem-block),
  .mem-panel[data-stage] .mem-ledger[data-deck]>.mem-block:has(.mem-kpiline,.mem-review,.mem-figures,.mem-events),
  .mem-panel[data-stage] .mem-ledger:not(:has(.mem-treemap))>.mem-block:has(.mem-sankey) {grid-column:1/-1}
}
@container studio (min-width:1180px) {
  /* Keep all 54 calendar columns, the weekday gutter and a full month label. */
  .mem-panel[data-stage] .mem-ledger[data-deck=overview] {grid-template-columns:minmax(0,2.25fr) minmax(0,1fr)}
}
@container studio (max-width:740px){
  .mem-panel[data-stage] .area-grid {grid-template-columns:minmax(0,1fr);gap:14px}
  .mem-panel[data-stage] .mem-kpiline {grid-template-columns:repeat(2,minmax(0,1fr))}
  .mem-panel[data-stage] .mem-kpi:nth-child(3) {box-shadow:inset 0 1px var(--line)}
  .mem-panel[data-stage] .mem-kpi:nth-child(4) {box-shadow:inset 1px 1px var(--line)}
  .mem-panel[data-stage] .mem-kpiline .mem-kpi {min-height:92px;padding:14px}
  .mem-panel[data-stage] .area-root {gap:14px}
  .mem-panel[data-stage] .area-hero {gap:10px;padding-top:0}
  .mem-panel[data-stage] .area-record {grid-template-columns:minmax(0,1fr) auto auto;font-size:12px;gap:8px}
  .mem-panel[data-stage] .area-kind {display:none}
  .mem-panel[data-stage] .mem-view {scrollbar-gutter:auto}
}
@container studio (max-width:560px) {
  .mem-panel[data-stage] .mem-tabs {gap:1px}
  .mem-panel[data-stage] .area-identity {flex-basis:158px}
  .mem-panel[data-stage] .area-hero .mem-action {padding-inline:10px;font-size:12px}
  .mem-panel[data-stage]>.mem-tabbar {min-height:56px}
  .mem-panel[data-stage] .mem-tab {height:34px;padding-inline:10px;font-size:13px}
  .mem-panel[data-stage] .mem-tab-icon,.mem-panel[data-stage] .mem-clock {display:none}
  .mem-panel[data-stage] .mem-tabbar-meta {gap:2px}
  .mem-panel[data-stage] .mem-view {padding-block-start:3px}
  .mem-panel[data-stage] .mem-ledger {gap:12px}
  .mem-panel[data-stage] .area-card {gap:12px}
  .mem-panel[data-stage] .area-figures {gap:10px}
  .mem-panel[data-stage] .area-total strong {font-size:34px}
  .mem-panel[data-stage] .area-bar {grid-template-columns:78px minmax(30px,1fr) 5ch 3ch;gap:6px;padding-block:7px}
  .mem-panel[data-stage] .area-record {grid-template-columns:minmax(0,1fr) auto;gap:0 10px;padding:11px 0}
  .mem-panel[data-stage] .area-record-open {grid-column:1/-1;width:100%;gap:9px;padding:0 0 5px}
  .mem-panel[data-stage] .area-record-open>svg {opacity:1;margin-left:auto}
  .mem-panel[data-stage] .area-origin {padding-left:39px}
  .mem-panel[data-stage] .area-index {gap:0}
  .mem-panel[data-stage] .area-index .area-card-head>.area-muted {display:none}
  .mem-panel[data-stage] .mem-filter {grid-template-columns:minmax(0,1fr);gap:7px}
  .mem-panel[data-stage] .mem-filter-option {padding:6px 9px;font-size:12px;gap:4px}
  .mem-panel[data-stage] .mem-result {padding-inline-start:0}
  .mem-panel[data-stage] .mem-result::before {display:none}
  .mem-panel[data-stage] .mem-result-title {flex:1 1 100%}
  .mem-panel[data-stage] .mem-sheet {padding:0;align-items:end}
  .mem-panel[data-stage] .mem-sheet-panel {border-radius:18px 18px 0 0}
}
@container studio (max-width:360px){
  .mem-panel[data-stage] .mem-tab {padding-inline:7px;font-size:12px}
  .mem-panel[data-stage] .area-heading {font-size:15px}
  .mem-panel[data-stage] .area-segments button {padding:5px 7px}
  .mem-panel[data-stage] .area-hero .mem-action {min-height:32px}
}
@container studio (max-width:310px){
  .mem-panel[data-stage]>.mem-tabbar {gap:3px}
  .mem-panel[data-stage] .mem-tab {padding-inline:4px}
  .mem-panel[data-stage] .mem-tabbar-meta {gap:0}
  .mem-panel[data-stage] :is(.mem-refresh,.mem-locale) {width:28px}
}
.mem-options {
  container:options / inline-size;
  min-width:0;
  font-family:var(--ui);
  overflow-wrap:anywhere;
}
.mem-options :where(input,textarea,select,button) {max-width:100%;min-width:0}
.mem-options .option-group {
  background:var(--paper);border:1px solid var(--line);border-radius:var(--soft);
  padding:var(--pad);box-shadow:var(--panel-shadow)
}
.mem-options .option-group h3 {font:630 17px/1.5 var(--ui);letter-spacing:var(--tight);margin:0 0 8px}
.mem-options .option-field {
  min-width:0;display:grid;grid-template-columns:minmax(145px,29%) minmax(0,1fr);
  align-items:start;gap:10px 18px;padding:16px 0;border-top:1px solid var(--line)
}
.mem-options .option-field:last-child {padding-bottom:0}
.mem-options .option-field>label {padding-top:3px;font-size:14px;line-height:1.55;font-weight:520}
.mem-options .option-field>div {min-width:0}
.mem-options .option-field :is(input,select,textarea) {height:auto;min-height:38px;max-width:100%;line-height:1.5}
.mem-options .option-field :is(input,select,textarea):focus {outline:2px solid var(--primary);outline-offset:1px}
.mem-options button:not(:disabled):hover {filter:brightness(.96)}
.mem-options .option-actions {
  display:flex;align-items:center;flex-wrap:wrap;gap:8px;justify-content:flex-end;
  padding:12px;border-radius:12px;border:1px solid var(--line);background:var(--paper);
  box-shadow:var(--panel-shadow);position:sticky;bottom:8px;z-index:2
}
.mem-options .option-actions button {min-height:34px}
.mem-options .option-actions [role=status] {order:-1;flex:1 1 165px;max-height:5em;overflow:auto;margin:0 auto 0 0}
.mem-options .option-field :is(input,select,textarea,button) {scroll-margin-block:16px 130px}
.mem-options .option-links {display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-height:34px}
.mem-options .option-links button {
  font:550 13px/1.4 var(--ui);cursor:pointer;background:var(--paper);color:var(--sub);
  border:1px solid var(--line);border-radius:10px;padding:7px 11px;
}
.mem-options .option-links button:hover {color:var(--primary);border-color:var(--primary)}
.mem-options .option-group:focus {outline:none}
.mem-options .option-group:focus-visible {outline:2px solid var(--primary)}
@container options (max-width:560px) {
  .mem-options .option-field {grid-template-columns:minmax(0,1fr);gap:7px;padding:13px 0}
  .mem-options .option-field>label {padding:0}
  .mem-options .option-field:has([role=switch]) {position:relative}
  .mem-options .option-field:has([role=switch])>label {min-height:24px;padding-right:50px}
  .mem-options .option-field [role=switch] {position:absolute!important;top:13px;right:0}
  .mem-options .option-actions {gap:6px;position:static;padding:10px}
}
@media (prefers-reduced-motion:reduce){
  .mem-panel[data-stage] *,.mem-panel[data-stage] *::before,.mem-options * {
    animation:none!important;transition:none!important;scroll-behavior:auto!important;
  }
  .mem-panel[data-stage] button:enabled:active {transform:none}
}
@media (forced-colors:active) {
  .mem-panel[data-stage] .area-dots {background:Canvas;mask-image:none}
  .mem-panel[data-stage] .area-dots span {border:3px solid Highlight}
  .mem-panel[data-stage] [aria-pressed=true] {outline:2px solid Highlight}
}
`

/** The DSH plug-in settings slot may mount before the first sidebar tab. */
export function installMemoryStyles(doc) {
  if (!doc || doc.querySelector('style[data-plugin-css="dsh-obsidian-mem/surface"]')) return
  const el = doc.createElement('style')
  el.setAttribute('data-plugin-css', 'dsh-obsidian-mem/surface')
  el.textContent = sheet
  doc.head.appendChild(el)
}
