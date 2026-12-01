import { PALETTE, type ColourName } from '../tui/theme';

// The page itself and how it looks. Its colours are the terminal client's own (keeper/tui/theme.ts),
// taken from there and not written a second time: a span of the conversation is drawn in the
// browser with the colour the terminal would give it.

const rgb = (name: ColourName): string => `rgb(${PALETTE[name][0].join(' ')})`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>teneral</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<div id="app">
  <nav id="inbox" aria-label="Everything there is to look at"></nav>
  <main id="talk" aria-label="The conversation">
    <header class="bar"><span id="who"></span><span id="state"></span></header>
    <div id="rows" tabindex="0"></div>
    <div id="doing"></div>
    <div id="chips"></div>
    <form id="say">
      <label for="line">›</label>
      <textarea id="line" rows="1" placeholder="type to talk, Enter sends · / runs a command · paste or drop an image" autocomplete="off" spellcheck="false"></textarea>
      <button type="button" id="stop" hidden>interrupt</button>
    </form>
  </main>
  <section id="side" aria-label="What was opened from the list"></section>
</div>
<footer id="foot"></footer>
<span id="probe" aria-hidden="true">0000000000</span>
<script type="module" src="/app.js"></script>
</body>
</html>
`;

export const STYLE = `
:root {
  --ink: ${rgb('ink')}; --paper: ${rgb('paper')}; --slab: ${rgb('slab')}; --deep: ${rgb('deep')};
  --dim: #9c988f; --line: #34332f; --raised: #22211e; --needs: #2a2415; --needs-line: #6b5620;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--ink); color: var(--paper); font: 13px/1.55 "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace; display: flex; flex-direction: column; }
button, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
#app { flex: 1; min-height: 0; display: grid; grid-template-columns: 296px minmax(0, 1.2fr) minmax(0, 1fr); }
#app.alone { grid-template-columns: 296px minmax(0, 1fr); }
#app.alone #side { display: none; }
#inbox { border-right: 1px solid var(--line); overflow-y: auto; padding-bottom: 12px; }
#inbox h2 { margin: 0; padding: 14px 16px 6px; font-size: 11px; font-weight: 400; letter-spacing: .08em; color: var(--dim); text-transform: uppercase; }
#inbox button { display: flex; flex-direction: column; gap: 2px; width: calc(100% - 16px); margin: 0 8px 6px; padding: 8px 10px; text-align: left; background: transparent; border: 1px solid var(--line); border-radius: 4px; }
#inbox button.open { background: var(--raised); }
#inbox button.needs { border-color: var(--needs-line); background: var(--needs); }
#inbox button span.top { display: flex; justify-content: space-between; gap: 8px; }
#inbox button span.about { color: var(--dim); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#inbox .mark { color: var(--dim); white-space: nowrap; }
#inbox .needs .mark { color: ${rgb('amber')}; }
#inbox .ended .dot { color: ${rgb('accent')}; }
#inbox .working .dot { color: ${rgb('amber')}; }
#talk { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-right: 1px solid var(--line); }
.bar { height: 32px; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 14px; border-bottom: 1px solid var(--line); color: var(--dim); font-size: 12px; white-space: nowrap; overflow: hidden; }
.bar .name { color: ${rgb('brand')}; }
#rows { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 16px; white-space: pre; outline: none; }
#rows .entry { margin: 0; }
#rows .gap { height: 1.55em; }
#doing { flex: none; padding: 0 16px 4px; color: ${rgb('amber')}; min-height: 1.55em; white-space: nowrap; overflow: hidden; }
#say { flex: none; display: flex; gap: 10px; align-items: flex-start; margin: 0 16px 12px; padding: 8px 12px; border: 1px solid var(--deep); border-radius: 6px; }
#chips { flex: none; display: flex; flex-wrap: wrap; gap: 6px; padding: 0 16px; }
#chips:not(:empty) { padding-bottom: 6px; }
#chips button { background: var(--raised); border: 1px solid var(--line); border-radius: 4px; padding: 2px 8px; color: var(--dim); }
#talk.over { outline: 1px dashed var(--deep); outline-offset: -6px; }
#inbox button.plain { flex-direction: row; justify-content: space-between; color: var(--dim); }
#side .text { white-space: pre-wrap; padding: 4px 14px; }
#say label { color: ${rgb('accent')}; }
#say textarea { flex: 1; min-width: 0; resize: none; background: transparent; border: 0; outline: none; max-height: 12.4em; }
#say button { background: transparent; border: 1px solid var(--deep); border-radius: 4px; padding: 0 10px; }
#side { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
#side .body { flex: 1; min-height: 0; overflow: auto; padding: 10px 0; white-space: pre; font-size: 12.5px; }
#side .body > div { padding: 0 14px; }
#side .file { color: var(--dim); padding-top: 10px; }
#side .add { background: #17291b; color: #a6d9a0; }
#side .del { background: #2e1a18; color: #e8a9a2; }
#side .hunk { color: var(--dim); }
#side .told, #side .tool { color: var(--dim); }
#side .acts { flex: none; display: flex; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--line); }
#side .acts button { height: 36px; padding: 0 14px; background: transparent; border: 1px solid var(--deep); border-radius: 4px; }
#side .acts button.go { background: ${rgb('amber')}; color: #1a1408; border: 0; font-weight: 700; }
#side .said { white-space: pre-wrap; padding: 6px 14px; color: var(--dim); }
#foot { flex: none; height: 26px; display: flex; font-size: 12px; line-height: 26px; white-space: nowrap; overflow: hidden; }
#foot span { padding: 0 12px; }
#foot .fill { flex: 1; background: var(--raised); }
#foot .paper { background: var(--paper); color: var(--ink); font-weight: 700; }
#foot .deep { background: var(--deep); }
#foot .slab { background: var(--slab); }
#foot .plain { background: var(--line); }
#foot .warn { background: #8a3b32; color: #ffece8; font-weight: 700; }
#foot .good { background: #2f5a33; color: #e3f4e0; }
#foot .amber { background: #6b5620; color: #f7e7bd; }
#probe { position: absolute; visibility: hidden; white-space: pre; }
.b { font-weight: 700; } .i { font-style: italic; } .u { text-decoration: underline; }
${(Object.keys(PALETTE) as ColourName[]).map((name) => `.fg-${name} { color: ${rgb(name)}; } .bg-${name} { background: ${rgb(name)}; }`).join('\n')}
.fg-dim { color: var(--dim); }
@media (max-width: 900px) {
  #app, #app.alone { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto; }
  #inbox { border-right: 0; border-bottom: 1px solid var(--line); max-height: 30vh; }
  #talk { border-right: 0; }
}
`;
