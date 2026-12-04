import { iconStyles } from './icons';
import { PALETTE, type ColourName } from '../tui/theme';

// The page itself and how it looks.
//
// It is the agent's page, so it bears the agent's name and face: the tab, the head of the list and
// the conversation are named after the individual, with its own picture where it keeps one, and
// the project is said once, small, at the foot of the list. The few colours that mean something
// (the individual's green, the owner's blue, amber for what waits, red for what failed) are the
// terminal client's own (keeper/tui/theme.ts), so a thing has one colour wherever it is seen.

const rgb = (name: ColourName): string => `rgb(${PALETTE[name][0].join(' ')})`;

/** The project's mark: an old skin, open at the top, and what came out of it. One colour, so it sits on any ground. */
export const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><path d="M10.2 7.4A11 11 0 1 0 21.8 7.4" stroke="${rgb('brand')}" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="13.2" r="5.2" fill="${rgb('brand')}"/></svg>`;

/** The tab's picture for an agent that keeps none of its own: its initial, on the mark's green. */
export function initial(name: string): string {
  const letter = ([...name.trim()][0] ?? '·').toUpperCase().replace(/[<>&"']/g, '·');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6fd0a8"/><stop offset="1" stop-color="#2f7f6b"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif" font-size="34" font-weight="700" fill="#0c1512">${letter}</text></svg>`;
}

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>…</title>
<link rel="icon" id="icon" href="/icon.svg">
<link rel="stylesheet" href="/app.css">
</head>
<body>
<div id="app">
  <div id="rail">
    <header class="me">
      <span class="face" id="face" aria-hidden="true"></span>
      <span class="who"><strong id="me-name"></strong><span id="me-state"></span></span>
    </header>
    <nav id="inbox" aria-label="The agent and everything there is to look at"></nav>
    <footer class="made"><img src="/mark.svg" alt="" width="16" height="16"><span>teneral</span></footer>
  </div>
  <main id="talk" aria-label="The conversation">
    <header class="bar">
      <button type="button" id="tasks" aria-controls="rail" aria-expanded="false">Tasks</button>
      <span class="face small" aria-hidden="true"></span>
      <h1 id="who"></h1>
      <span id="state"></span>
      <span class="grow"></span>
      <button type="button" id="beside" class="ghost" title="What goes on beside the conversation"><span class="ic ic-side" aria-hidden="true"></span><span>Details</span></button>
    </header>
    <div id="rows" tabindex="0" aria-label="Messages"><div id="feed"></div></div>
    <button type="button" id="latest" hidden><span class="ic ic-down" aria-hidden="true"></span>Latest</button>
    <div id="dock">
      <div id="doing" role="status" aria-live="polite"></div>
      <div id="chips"></div>
      <form id="say">
        <div id="about" hidden><span id="about-text"></span><button type="button" id="about-off">Remove</button></div>
        <div class="field">
          <textarea aria-label="Message" id="line" rows="1" placeholder="Write a message…" autocomplete="off" spellcheck="false"></textarea>
        </div>
        <div class="tools">
          <button type="button" id="attach" class="ghost" title="Attach an image (or paste or drop one)"><span class="ic ic-image" aria-hidden="true"></span><span>Image</span></button>
          <input type="file" id="file" accept="image/*" multiple hidden>
          <span class="hint"><kbd>Enter</kbd> sends · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line · <kbd>/</kbd> commands</span>
          <span class="grow"></span>
          <button type="button" id="stop" title="Stop the turn · Esc" hidden><span class="ic" aria-hidden="true"></span>Stop</button>
          <button type="submit" id="send" aria-label="Send" title="Send · Enter"><span class="ic ic-up" aria-hidden="true"></span><span>Send</span></button>
        </div>
      </form>
    </div>
  </main>
  <aside id="side" aria-label="What was opened from the list"></aside>
</div>
<dialog id="model-editor" aria-labelledby="model-title">
  <h2 id="model-title" tabindex="-1" autofocus>Edit model</h2>
  <p id="model-current" aria-live="polite"></p>
  <form id="model-form" hidden>
    <div id="model-suggestions" hidden>
      <label for="model-choice">Suggested models</label>
      <select id="model-choice"></select>
    </div>
    <label for="model-id">Model ID</label>
    <input id="model-id" required autocomplete="off" spellcheck="false">
    <button type="submit">Review change</button>
  </form>
  <div id="model-review" hidden>
    <h3 id="model-target" tabindex="-1" aria-describedby="model-effect"></h3>
    <p id="model-effect">Confirmation sends two test requests to your provider. If both pass, the model is saved and the agent’s body restarts. A turn in progress starts over.</p>
    <button type="button" id="model-back">Back</button>
    <button type="button" id="model-confirm" aria-describedby="model-effect">Probe and restart</button>
  </div>
  <p id="model-status" role="status"></p>
  <p id="model-error" role="alert"></p>
  <button type="button" id="model-close">Cancel</button>
</dialog>
<footer id="foot"></footer>
<script type="module" src="/app.js"></script>
</body>
</html>
`;

export const STYLE = `
:root {
  --brand: ${rgb('brand')}; --owner: #7fb2ff; --amber: #f2c66d; --bad: #f47d6d; --good: #6ed39a; --code: #d5b3ff;
  /* The ground: night blue, a little lighter with each step towards the eye. */
  --bg: #0c0e13; --rail: #10131a; --card: #151922; --raised: #1c212c; --hover: #232936; --line: #222835; --edge: #323a4a;
  --text: #eceef3; --soft: #c5cad6; --muted: #929aab; --faint: #667085;
  /* Hues that say what a thing is: each kind of work has one, and it is the same wherever the thing is shown. */
  --violet: #a78bfa; --cyan: #5ccfe6; --orange: #f59e6b; --pink: #f08cc3; --blue: #7fb2ff; --green: #5fd3a2; --red: #f47d6d; --yellow: #f2c66d; --gray: #8a93a6;
  --brand-wash: color-mix(in srgb, var(--brand) 12%, transparent); --owner-wash: color-mix(in srgb, var(--owner) 16%, var(--card));
  --measure: 940px;
  --sans: "Inter", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif;
  --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--bg); color: var(--text); font: 14px/1.5 var(--sans); display: flex; flex-direction: column; -webkit-font-smoothing: antialiased; }
button, textarea, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
h1, h2, h3, p { margin: 0; }
[hidden] { display: none !important; }
::selection { background: color-mix(in srgb, var(--owner) 40%, transparent); }

/* Three places: the list, the conversation, and what was opened from the list. The conversation is never replaced. */
#app { position: relative; flex: 1; min-height: 0; display: grid; grid-template-columns: 272px minmax(0, 1fr) minmax(380px, 32%); }
/* A report is read: it takes the room of a page, and the conversation stays beside it as a column. */
#app.reading { grid-template-columns: 272px minmax(340px, 1fr) minmax(560px, 58%); }

/* ── The list ── */
#rail { display: flex; flex-direction: column; min-height: 0; background: var(--rail); border-right: 1px solid var(--line); }
.me { flex: none; display: flex; align-items: center; gap: 12px; padding: 16px 16px 14px; }
.face { flex: none; position: relative; width: 44px; height: 44px; border-radius: 14px; background: var(--raised) var(--face, none) center / cover no-repeat; box-shadow: 0 0 0 1px var(--edge); }
.face::after { content: ''; position: absolute; right: -3px; bottom: -3px; width: 12px; height: 12px; border-radius: 50%; background: var(--faint); border: 3px solid var(--rail); }
.face.working::after { background: var(--brand); } .face.needs::after { background: var(--amber); } .face.down::after { background: var(--bad); }
.me .who { display: flex; flex-direction: column; min-width: 0; }
.me strong { font-size: 17px; font-weight: 650; letter-spacing: -.01em; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#me-state { color: var(--muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#inbox { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px 8px; }
#inbox h2 { display: flex; justify-content: space-between; padding: 14px 8px 4px; font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
#inbox h2 span { font-variant-numeric: tabular-nums; letter-spacing: 0; }
#inbox p { padding: 12px 8px; color: var(--faint); font-size: 12.5px; }
#inbox button { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto; column-gap: 10px; align-items: center; width: 100%; padding: 7px 8px; text-align: left; background: transparent; border: 0; border-radius: 8px; }
#inbox .title { font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#inbox .mark { max-width: 9.5em; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#inbox .needs .mark { color: var(--amber); }
#inbox button:hover { background: var(--hover); }
#inbox button.open { background: var(--raised); box-shadow: inset 0 0 0 1px var(--edge); }
/* How a thing stands, by shape as well as colour. */
.dot { flex: none; display: inline-block; width: 9px; height: 9px; border-radius: 50%; border: 2px solid var(--faint); }
.needs > .dot { background: var(--amber); border-color: var(--amber); border-radius: 2px; transform: rotate(45deg); }
.working > .dot { border-color: var(--brand); background: var(--brand-wash); }
.ended > .dot { background: var(--brand); border-color: var(--brand); }
.made { flex: none; display: flex; align-items: center; gap: 7px; padding: 10px 16px; color: var(--faint); font-size: 12px; letter-spacing: .02em; border-top: 1px solid var(--line); }

/* ── The conversation ── */
#talk { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.bar { flex: none; height: 52px; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 22px; border-bottom: 1px solid var(--line); white-space: nowrap; overflow: hidden; }
.bar h1 { font-size: 15px; font-weight: 650; letter-spacing: -.005em; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
#tasks { display: none; }
#state { display: inline-flex; align-items: center; gap: 7px; padding: 3px 10px; border-radius: 999px; background: var(--raised); color: var(--muted); font-size: 12px; }
#state::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--faint); }
#state.active { color: var(--text); } #state.active::before { background: var(--brand); }
#state.needs { color: var(--amber); } #state.needs::before { background: var(--amber); }
#state.down { color: var(--bad); } #state.down::before { background: var(--bad); }
#rows { flex: 1; min-height: 0; overflow-y: auto; outline: none; mask-image: linear-gradient(to bottom, #000 calc(100% - 18px), transparent); }
#feed { width: 100%; max-width: calc(var(--measure) + 44px); margin: 0 auto; padding: 18px 22px 10px; }

.e { margin-top: 14px; overflow-wrap: anywhere; }
.e:first-child { margin-top: 0; }
.day { display: flex; align-items: center; gap: 12px; margin: 22px 0 6px; color: var(--faint); font-size: 12px; font-weight: 550; }
.day::before, .day::after { content: ''; flex: 1; height: 1px; background: var(--line); }
.when { color: var(--faint); font-size: 11.5px; font-variant-numeric: tabular-nums; }

/* What the owner said: at the right, on a ground of its own. */
.e-owner { display: flex; flex-direction: column; align-items: flex-end; margin-top: 20px; }
.e-owner .bubble { max-width: min(680px, 88%); padding: 9px 14px; border-radius: 16px 16px 4px 16px; background: var(--owner-wash); border: 1px solid color-mix(in srgb, var(--owner) 26%, transparent); font-size: 14.5px; line-height: 1.55; white-space: pre-wrap; }
.e-owner .meta { display: flex; gap: 8px; margin: 4px 4px 0 0; color: var(--faint); font-size: 11.5px; }
.e-owner .meta .state { color: var(--amber); }
.e-owner.waits .bubble { opacity: .72; border-style: dashed; }
.e-owner .shots { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-bottom: 6px; max-width: min(680px, 88%); }
.e-owner .shots a { display: block; border-radius: 10px; overflow: hidden; border: 1px solid var(--edge); background: var(--raised); }
.e-owner .shots img { display: block; max-width: 260px; max-height: 200px; object-fit: cover; }
.e-owner .shots .gone { padding: 8px 12px; color: var(--muted); font-size: 12.5px; }

/* What the agent answered. A turn's first answer is headed by who speaks. */
.speaker { display: flex; align-items: center; gap: 9px; margin: 22px 0 -6px; }
.speaker .face { width: 24px; height: 24px; border-radius: 8px; box-shadow: none; }
.speaker .face::after { display: none; }
.speaker strong { font-size: 13.5px; font-weight: 650; color: var(--brand); }
.e-reply .rich { font-size: 14.5px; line-height: 1.62; color: var(--text); }
.e-reply.aside .rich { color: var(--soft); font-size: 13.5px; }
.rich > :first-child, .rich > * > :first-child { margin-top: 0; } .rich > :last-child, .rich > * > :last-child { margin-bottom: 0; }
.rich :is(p, ul, ol, pre, table, blockquote) { margin: 9px 0; }
.rich :is(h1, h2, h3, h4, h5, h6) { margin: 18px 0 6px; font-size: 15.5px; line-height: 1.3; font-weight: 650; letter-spacing: -.005em; }
.rich :is(ul, ol) { padding-left: 22px; } .rich li { margin: 3px 0; } .rich li::marker { color: var(--faint); }
.rich strong { font-weight: 650; }
.rich code { font: 12.5px/1.5 var(--mono); background: var(--raised); border-radius: 5px; padding: 1.5px 5px; color: var(--code); }
.rich pre { white-space: pre; overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; }
.rich pre code { background: none; padding: 0; color: var(--soft); }
.rich table { border-collapse: collapse; display: block; max-width: 100%; overflow-x: auto; font-size: 13.5px; }
.rich :is(th, td) { padding: 6px 16px 6px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.rich th { color: var(--muted); font-size: 12px; font-weight: 600; }
.rich blockquote { margin-inline: 0; padding-left: 13px; border-left: 2px solid var(--edge); color: var(--soft); }
.rich a { color: var(--owner); text-underline-offset: 2px; }
.rich img { max-width: 100%; border-radius: 8px; }
.as-written { white-space: pre-wrap; font-size: 14.5px; line-height: 1.6; }

/* What the agent did: one line a step, and all of it on opening. Steps in a row are one block. */
.e-tool, .e-reasoning { margin-top: 0; }
.e-tool > details, .e-reasoning > details { border: 1px solid var(--line); border-top-width: 0; background: var(--card); }
.e.first-step { margin-top: 12px; }
.e.first-step > details { border-top-width: 1px; border-radius: 10px 10px 0 0; }
.e.last-step > details { border-radius: 0 0 10px 10px; }
.e.first-step.last-step > details { border-radius: 10px; }
.e-tool summary, .e-reasoning summary { display: grid; grid-template-columns: 16px auto minmax(0, 1fr) auto; align-items: center; column-gap: 9px; padding: 6px 12px; cursor: pointer; list-style: none; font-size: 12.5px; color: var(--muted); }
.e-tool summary::-webkit-details-marker, .e-reasoning summary::-webkit-details-marker { display: none; }
.e-tool summary:hover, .e-reasoning summary:hover { background: var(--raised); color: var(--soft); }
.e-tool .sign { width: 14px; height: 14px; border-radius: 50%; display: inline-grid; place-items: center; font-size: 9px; font-weight: 800; line-height: 1; color: var(--bg); background: var(--faint); }
.e-tool.ok .sign { background: color-mix(in srgb, var(--good) 75%, var(--bg)); }
.e-tool.failed .sign, .e-tool.cut .sign { background: var(--bad); }
.e-tool.running .sign { background: transparent; border: 2px solid var(--edge); border-top-color: var(--brand); }
.e-tool .name { font: 600 12px/1.4 var(--mono); color: var(--soft); }
.e-tool .gist { font: 12px/1.4 var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.e-tool .took { font-size: 11.5px; font-variant-numeric: tabular-nums; color: var(--faint); }
.e-tool.failed .took, .e-tool.cut .took { color: var(--bad); }
.e-tool details[open] > summary { border-bottom: 1px solid var(--line); color: var(--soft); }
.e-tool .more { padding: 10px 12px 12px; display: grid; gap: 10px; }
.e-tool .more h4 { margin: 0 0 4px; font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
.e-tool .more pre { margin: 0; max-height: 420px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.55 var(--mono); color: var(--soft); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 9px 11px; }
.e-tool .args { display: grid; gap: 6px; }
.e-tool .arg { display: grid; grid-template-columns: minmax(64px, max-content) minmax(0, 1fr); gap: 10px; align-items: start; }
.e-tool .arg .key { padding-top: 9px; font: 12px/1.55 var(--mono); color: var(--faint); }
.e-tool .more .none { color: var(--faint); font-size: 12.5px; }
.e-reasoning summary { grid-template-columns: 16px minmax(0, 1fr); font-style: italic; }
.e-reasoning .sign { color: var(--faint); font-style: normal; text-align: center; }
.e-reasoning .more { padding: 10px 14px 12px; white-space: pre-wrap; color: var(--soft); font-size: 13.5px; line-height: 1.6; font-style: italic; }

/* What the stem did, what woke the agent, and what this page says itself. */
.e-notice .title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; font-weight: 650; font-size: 13.5px; }
.e-notice .move { font: 12px/1.4 var(--mono); color: var(--muted); font-weight: 400; }
.e-notice .lead { margin-top: 4px; color: var(--soft); white-space: pre-wrap; font-size: 13.5px; }
.e-notice pre { margin: 8px 0 0; max-height: 320px; overflow: auto; white-space: pre-wrap; font: 12px/1.55 var(--mono); color: var(--muted); }
.e-quiet { display: flex; align-items: baseline; gap: 9px; color: var(--muted); font-size: 12.5px; }
.e-quiet .label { flex: none; padding: 1px 8px; border-radius: 999px; background: var(--raised); color: var(--soft); font-size: 11.5px; font-weight: 600; }
.e-quiet .text { flex: 1; min-width: 0; padding: 0; border: 0; background: none; color: inherit; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.e-quiet.wide .text { white-space: pre-wrap; }
.e-quiet { flex-wrap: wrap; } .e-quiet .shots { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.e-quiet .shots a, .e-owner .shots a { display: block; border-radius: 10px; overflow: hidden; border: 1px solid var(--edge); background: var(--raised); }
.e-quiet .shots img { display: block; max-width: 220px; max-height: 160px; object-fit: cover; }
.e-note, .e-warning { color: var(--muted); font-size: 12.5px; white-space: pre-wrap; text-align: center; }
.e-warning { color: var(--amber); }
.e-page { border: 1px solid var(--line); border-radius: 12px; background: var(--card); padding: 12px 16px; }
.e-page h3 { font-size: 13.5px; font-weight: 650; margin-bottom: 6px; }
.e-page p { white-space: pre-wrap; color: var(--soft); font-size: 13.5px; margin-top: 6px; }
.e.own { opacity: .86; }

#latest { position: absolute; left: 50%; bottom: 128px; transform: translateX(-50%); z-index: 1; padding: 6px 14px 6px 12px; border-radius: 999px; border: 1px solid var(--edge); background: var(--raised); box-shadow: 0 8px 24px #0009; font-size: 12.5px; font-weight: 600; }
#latest::before { content: '↓  '; color: var(--brand); }
#latest:hover { border-color: var(--text); }

/* ── Where the owner writes, and the line over it that says what the body is doing ── */
#dock { flex: none; width: 100%; max-width: calc(var(--measure) + 44px); margin: 0 auto; padding: 0 22px 16px; }
#doing { min-height: 24px; display: flex; align-items: center; gap: 8px; padding: 2px 4px 6px; color: var(--muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; }
#doing .pulse { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--brand); }
#doing.waits .pulse { background: var(--amber); } #doing.trouble .pulse { background: var(--bad); } #doing.idle .pulse { background: var(--faint); }
#doing .lead { color: var(--text); font-weight: 550; }
#doing.waits .lead { color: var(--amber); } #doing.trouble .lead { color: #f2bcaf; }
#doing .rest { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
#doing kbd { font: 11px/1.4 var(--mono); padding: 1px 5px; border: 1px solid var(--edge); border-radius: 4px; color: var(--muted); }
#chips { display: flex; flex-wrap: wrap; gap: 6px; }
#chips:not(:empty) { padding-bottom: 8px; }
#chips button { background: var(--raised); border: 1px solid var(--edge); border-radius: 8px; padding: 3px 10px; color: var(--soft); font-size: 12.5px; }
#talk.over #say { border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-wash); }
#say { border: 1px solid var(--edge); border-radius: 16px; background: var(--card); transition: border-color .12s, box-shadow .12s; }
#say:focus-within { border-color: color-mix(in srgb, var(--owner) 70%, var(--edge)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--owner) 14%, transparent); }
#about { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 8px 6px 14px; border-bottom: 1px solid var(--line); font-size: 12.5px; font-weight: 600; color: var(--soft); }
#about-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#say .field { display: flex; gap: 8px; align-items: flex-end; padding: 8px 8px 8px 16px; }
#say textarea { flex: 1; min-width: 0; resize: none; background: transparent; border: 0; outline: none; max-height: 14em; font-size: 14.5px; line-height: 1.5; padding: 6px 0; }
#say textarea::placeholder { color: var(--faint); }
#say button, #side button { min-height: 34px; padding: 0 14px; border-radius: 10px; background: transparent; border: 1px solid var(--edge); font-weight: 600; white-space: nowrap; }
#say button:hover, #side button:hover { border-color: var(--text); }
#say #about-off { min-height: 24px; padding: 0 9px; font-size: 12px; border-radius: 7px; }
#say #send { display: inline-flex; align-items: center; gap: 7px; background: var(--text); color: var(--bg); border-color: var(--text); }
#say #send:hover { background: #fff; }
#say #stop { color: #f2bcaf; border-color: color-mix(in srgb, var(--bad) 60%, var(--edge)); }
${iconStyles}

/* ── What was opened from the list ── */
#side { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-left: 1px solid var(--line); background: var(--rail); }
#side .bar { padding: 0 12px 0 18px; }
#side .bar > span { color: var(--muted); font-size: 12.5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
#side .bar button { min-height: 30px; font-size: 12.5px; }
#side .lead { flex: none; padding: 16px 18px 14px; border-bottom: 1px solid var(--line); }
#side .lead h2 { font-size: 17px; line-height: 1.3; font-weight: 650; overflow-wrap: anywhere; outline: none; }
#side .stand { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; }
#side .stand.needs { color: var(--amber); } #side .stand.working { color: var(--brand); } #side .stand.ended { color: var(--brand); }
#side .stand .mark { color: var(--muted); }
#side .about { margin-top: 4px; color: var(--muted); overflow-wrap: anywhere; font-size: 13px; }
#side .body { flex: 1; min-height: 0; overflow: auto; padding: 10px 0 16px; white-space: pre; font: 12px/1.65 var(--mono); }
#side .body > * { padding-inline: 18px; }
#side .body h3 { font: 600 11px/1.5 var(--sans); letter-spacing: .06em; text-transform: uppercase; color: var(--faint); padding-top: 10px; padding-bottom: 6px; white-space: normal; }
#side .text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--soft); }
#side .file { color: var(--text); padding-top: 12px; padding-bottom: 2px; font-weight: 650; }
#side .add { background: #14261a; color: #a6d9a0; }
#side .del { background: #2b1917; color: #e8a9a2; }
#side .hunk { color: var(--faint); }
#side .told, #side .tool, #side .result, #side .said, #side .note { font: 13.5px/1.55 var(--sans); white-space: pre-wrap; overflow-wrap: anywhere; padding-block: 4px; }
#side .tool { font: 12px/1.6 var(--mono); color: var(--muted); }
#side .told, #side .note { color: var(--muted); }
#side .result { color: #e8a9a2; }
#side .who { display: block; font-size: 11.5px; font-weight: 600; color: var(--faint); }
#side .acts { flex: none; display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 18px; border-top: 1px solid var(--line); }
#side .acts button.go { background: var(--amber); color: #1a1408; border-color: var(--amber); }

/* Beside the conversation when nothing is opened: what goes on now, the agenda, and what the terminal answers on asking. */
#side .tabs { flex: none; display: flex; gap: 2px; height: 52px; align-items: center; padding: 0 10px; border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; }
#side .tabs button { min-height: 30px; padding: 0 11px; border: 0; border-radius: 8px; color: var(--muted); font-weight: 550; font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
#side .tabs button:hover { background: var(--hover); color: var(--text); }
#side .tabs button.on { background: var(--raised); color: var(--text); box-shadow: inset 0 0 0 1px var(--edge); }
#side .tabs .n { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--faint); }
#side .body.home { white-space: normal; font: 13.5px/1.5 var(--sans); padding: 14px 0 18px; }
#side .body.home > * { padding-inline: 16px; }
#side .body.home > .text { white-space: pre-wrap; font: 12.5px/1.65 var(--mono); color: var(--soft); }
#side section { margin-top: 18px; display: grid; gap: 8px; }
#side section > h3 { display: flex; justify-content: space-between; padding: 0; font: 600 11px/1.5 var(--sans); letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
#side section > h3 span { letter-spacing: 0; font-variant-numeric: tabular-nums; }
#side .row { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto; column-gap: 10px; row-gap: 3px; align-items: center; width: 100%; min-height: 0; padding: 9px 12px; text-align: left; border: 1px solid var(--line); border-radius: 10px; background: var(--card); font-weight: 400; white-space: normal; }
#side .row .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#side .row .mark { color: var(--muted); font-size: 12px; }
#side .row.needs .mark { color: var(--amber); }
#side .row .cmd { grid-column: 2 / -1; font: 11.5px/1.5 var(--mono); color: var(--faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task { padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); display: grid; gap: 5px; }
.task .top { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--faint); }
.task .chip { padding: 1px 8px; border-radius: 999px; background: var(--raised); color: var(--soft); font-weight: 600; }
.task.asks { border-color: color-mix(in srgb, var(--amber) 45%, var(--line)); } .task.asks .chip { background: color-mix(in srgb, var(--amber) 22%, transparent); color: #f1ce8e; }
.task.queued .chip { background: var(--brand-wash); color: var(--brand); }
.task .mark { font: 11px/1.4 var(--mono); } .task .own { margin-left: auto; }
.task .what { color: var(--text); overflow-wrap: anywhere; }
.task .next { color: var(--muted); font-size: 12.5px; overflow-wrap: anywhere; }
.task .next .k { margin-right: 7px; font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
#side .task button { justify-self: start; min-height: 28px; font-size: 12.5px; margin-top: 2px; border-color: color-mix(in srgb, var(--amber) 50%, var(--edge)); }
#side button.all { justify-self: start; min-height: 28px; font-size: 12.5px; }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin: 0; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); font-size: 12.5px; }
.facts dt { color: var(--faint); } .facts dd { margin: 0; color: var(--soft); overflow-wrap: anywhere; }
.facts dd.good { color: #a6d9a0; } .facts dd.bad { color: #f2bcaf; }
/* The agenda in the list: a line each. */
#inbox button.task { display: grid; padding: 5px 8px; border: 0; background: transparent; gap: 0 10px; }
#inbox button.task:hover { background: var(--hover); }
#inbox button.task .title { font-weight: 400; color: var(--soft); font-size: 13px; }

#inbox, #rows, #side .body, .e pre { scrollbar-width: thin; scrollbar-color: var(--edge) transparent; }
button:focus-visible, #rows:focus-visible, #side .body:focus-visible, summary:focus-visible { outline: 2px solid var(--owner); outline-offset: -2px; }
#say button:focus-visible, #side button:focus-visible { outline-offset: 2px; }

/* ── The line at the bottom ── */
#foot { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 4px; padding: 5px 10px; background: var(--rail); border-top: 1px solid var(--line); font: 12px/1.4 var(--sans); }
#foot [data-segment] { min-width: 0; max-width: 100%; padding: 3px 9px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#foot .fill { flex: 1; }
#foot span { color: var(--faint); }
#foot [data-segment="workspace"] { max-width: min(28vw, 24rem); font: 11.5px/1.5 var(--mono); }
#foot button { min-height: 24px; border: 0; border-radius: 7px; background: transparent; color: var(--muted); font-weight: 550; }
#foot button:hover { background: var(--hover); color: var(--text); }
#foot button.warn { color: #ffd9cf; background: color-mix(in srgb, var(--bad) 28%, transparent); }
#foot .good { color: #a6d9a0; }
#foot .amber, #foot span.warn { color: #f1ce8e; }

#model-editor { width: min(32rem, calc(100% - 24px)); max-height: calc(100% - 24px); padding: 24px; background: var(--raised); color: var(--text); border: 1px solid var(--edge); border-radius: 16px; font: 14px/1.5 var(--sans); overflow-wrap: anywhere; box-shadow: 0 24px 64px #000b; }
#model-editor::backdrop { background: #0a0a0acc; }
#model-editor h2 { font-size: 17px; font-weight: 650; outline: none; }
#model-editor form { margin-top: 16px; }
#model-editor label { display: block; margin-top: 12px; color: var(--muted); font-size: 12.5px; }
#model-editor input, #model-editor select { width: 100%; margin-top: 4px; background: var(--bg); }
#model-editor button, #model-editor input, #model-editor select { padding: 8px 11px; border: 1px solid var(--edge); border-radius: 9px; }
#model-editor button { background: var(--bg); margin: 10px 6px 0 0; font-weight: 600; }
#model-editor button[aria-disabled="true"] { opacity: .65; cursor: default; }
#model-editor :is(input, select):focus-visible { outline: 2px solid var(--owner); }
#model-editor #model-confirm { background: var(--text); color: var(--bg); }
#model-status, #model-error { white-space: pre-wrap; }
#model-status:not(:empty), #model-error:not(:empty) { margin-top: 12px; }
#model-error { color: #f2bcaf; }


/* ── Small things many places share ── */
.grow { flex: 1; }
kbd { font: 11px/1.4 var(--mono); padding: 1px 5px; border: 1px solid var(--edge); border-bottom-width: 2px; border-radius: 5px; color: var(--muted); background: var(--raised); }
button.ghost { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 0 10px; border: 0 !important; border-radius: 8px; background: transparent; color: var(--muted); font-weight: 550; font-size: 12.5px; }
button.ghost:hover { background: var(--hover); color: var(--text); }
button.copy { display: inline-grid; place-items: center; width: 22px; height: 22px; min-height: 0 !important; padding: 0 !important; margin-left: 6px; border: 0 !important; border-radius: 6px; background: transparent; color: var(--faint); vertical-align: middle; }
button.copy:hover { background: var(--hover); color: var(--text); }
button.copy .ic { width: 13px; height: 13px; grid-area: 1 / 1; }
button.copy .ic-check { opacity: 0; color: var(--good); } button.copy.done .ic-check { opacity: 1; } button.copy.done .ic-copy { opacity: 0; }
.empty { display: flex; align-items: center; gap: 9px; padding: 12px; border: 1px dashed var(--edge); border-radius: 10px; color: var(--faint); font-size: 12.5px; }
/* Numbers that change stand in figures of one width, and what scrolls keeps the room of its bar: nothing shifts when a count grows or a list gets longer. */
#doing, #state, #me-state, #foot, .nowcard, .when, .took, .ago, .steps-head { font-variant-numeric: tabular-nums; }
#rows, #inbox, #side .body { scrollbar-gutter: stable; }

/* The head of the conversation. */
.bar { justify-content: flex-start; }
.face.small { width: 26px; height: 26px; border-radius: 9px; box-shadow: 0 0 0 1px var(--edge); }
.face.small::after { display: none; }
#beside { display: none; }

/* The list: an icon says what a thing is, its colour how it stands. */
#inbox button { grid-template-columns: 16px minmax(0, 1fr) auto; }
#inbox .kind { color: var(--faint); width: 17px; height: 17px; }
#inbox .needs .kind { color: var(--amber); } #inbox .working .kind { color: var(--brand); } #inbox .ended .kind { color: var(--brand); }
#inbox button.agent .kind { color: var(--owner); }
#inbox button.task .kind { width: 14px; height: 14px; }

/* Steps. */
.steps-head { margin: 14px 0 0 2px; color: var(--faint); font-size: 11.5px; font-weight: 600; letter-spacing: .02em; }
.steps-head.bad { color: #f2bcaf; }
.steps-head + .e.first-step { margin-top: 5px; }
.e-tool summary { grid-template-columns: 16px auto minmax(0, 1fr) auto 14px 12px; }
.e-reasoning summary { grid-template-columns: 16px auto minmax(0, 1fr) 12px; font-style: normal; }
.e-tool .kind, .e-reasoning .kind { width: 16px; height: 16px; color: var(--faint); }
.e-tool summary:hover .kind, .e-reasoning summary:hover .kind { color: var(--soft); }
.e-reasoning .name { font: 600 12px/1.4 var(--sans); color: var(--muted); font-style: italic; }
.e-reasoning .gist { font: italic 12.5px/1.4 var(--sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--faint); }
.e-reasoning details[open] .gist { visibility: hidden; }
.e-tool .sign { width: 13px; height: 13px; font-size: 8px; }
.turn { width: 12px; height: 12px; color: var(--faint); transition: transform .12s; }
details[open] > summary .turn { transform: rotate(90deg); }
.e-tool .more h4 { display: flex; align-items: center; }

/* Where the owner writes. */
#say .field { padding: 10px 14px 2px 16px; }
#say .tools { display: flex; align-items: center; gap: 6px; padding: 4px 8px 8px 8px; }
#say .hint { color: var(--faint); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#say #send, #say #stop { display: inline-flex; align-items: center; gap: 7px; min-height: 32px; }
#say #send .ic, #say #stop .ic { width: 14px; height: 14px; }
#latest { display: inline-flex; align-items: center; gap: 7px; bottom: 150px; }
#latest::before { content: none; }
#latest .ic { width: 14px; height: 14px; color: var(--brand); }

/* Beside the conversation: tabs with their icons, and cards. */
#side .tabs button .ic { width: 17px; height: 17px; }
#side .tabs button.on .ic { color: var(--brand); }
#side .unit { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; column-gap: 10px; row-gap: 3px; align-items: center; width: 100%; min-height: 0; padding: 10px 12px; text-align: left; border: 1px solid var(--line); border-radius: 10px; background: var(--card); font-weight: 400; white-space: normal; }
#side .unit:hover { border-color: var(--edge); background: var(--raised); }
#side .unit .kind { color: var(--faint); width: 20px; height: 20px; } #side .unit.working .kind { color: var(--brand); } #side .unit.needs .kind { color: var(--amber); }
#side .unit .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#side .unit .mark { font-size: 12px; color: var(--muted); padding: 1px 8px; border-radius: 999px; background: var(--raised); }
#side .unit.working .mark { color: var(--brand); background: var(--brand-wash); } #side .unit.needs .mark { color: #f1ce8e; background: color-mix(in srgb, var(--amber) 22%, transparent); }
#side .unit .sub { grid-column: 2 / -1; color: var(--muted); font-size: 12px; }
#side .unit .task-text { grid-column: 2 / -1; color: var(--soft); font-size: 12.5px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
#side .unit .cmd { grid-column: 2 / -1; font: 11.5px/1.5 var(--mono); color: var(--faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task .top .ic { width: 16px; height: 16px; color: var(--faint); }
.task.asks .top .ic { color: var(--amber); } .task.queued .top .ic { color: var(--brand); }
.task .own { margin-left: 0; padding: 0 7px; border: 1px solid var(--line); border-radius: 999px; }
.task .ago { margin-left: auto; }
.task .acts { display: flex; gap: 6px; margin-top: 2px; }
#side .task button { min-height: 26px; padding: 0 10px; font-size: 12px; border-color: var(--edge); margin: 0; }
#side .task button.go { background: var(--amber); color: #1a1408; border-color: var(--amber); }
.facts dt { display: inline-flex; align-items: center; gap: 7px; } .facts dt .ic { width: 13px; height: 13px; }

/* The line at the bottom: what it says, each with its icon. */
#foot [data-segment], #foot .link { display: inline-flex; align-items: center; gap: 6px; }
#foot .ic { width: 15px; height: 15px; flex: none; }
#foot .t { overflow: hidden; text-overflow: ellipsis; }
#foot .link { padding: 3px 9px; color: var(--faint); }
#foot .link.live .ic { color: var(--good); } #foot .link.lost { color: #f1ce8e; }
#foot .meter { width: 42px; height: 4px; border-radius: 2px; background: var(--edge); overflow: hidden; }
#foot .meter i { display: block; height: 100%; border-radius: 2px; background: currentColor; }


/* What the stem did: said as an event of the conversation. One line where that is all there is, a card where there is more to read. */
.e-notice { border: 1px solid var(--line); border-radius: 12px; background: var(--card); padding: 11px 14px; }
.e-notice .title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-weight: 600; font-size: 13.5px; }
.e-notice .title .ic { width: 15px; height: 15px; color: var(--good); }
.e-notice.warn .title .ic { color: var(--bad); }
.e-notice code { font: 12px/1.4 var(--mono); padding: 1px 6px; border-radius: 5px; background: var(--raised); color: var(--soft); font-weight: 400; }
.e-notice .to { color: var(--faint); }
.e-notice .when { margin-left: auto; font-weight: 400; }
.e-notice .said { margin-top: 6px; color: var(--soft); white-space: pre-wrap; font-size: 13.5px; }
.e-notice.line { border: 0; background: none; padding: 0; margin-top: 18px; }
.e-notice.line .title { justify-content: center; color: var(--muted); font-size: 12.5px; }
.e-notice.line .title::before, .e-notice.line .title::after { content: ''; flex: 1; height: 1px; background: var(--line); }
.e-notice.line .when { margin-left: 0; }

/* The buttons of the input: one to send, round and of the agent's colour; one to stop, plain and red. */
#say #send { width: 36px; height: 36px; min-height: 36px; padding: 0; justify-content: center; border-radius: 50%; border: 0; background: var(--brand); color: #07130e; transition: transform .08s, opacity .12s, background .12s; }
#say #send > span:not(.ic) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
#say #send .ic { width: 16px; height: 16px; }
#say #send:hover { background: color-mix(in srgb, var(--brand) 82%, #fff); }
#say #send:active { transform: scale(.94); }
#say #send.idle { background: var(--raised); color: var(--faint); cursor: default; }
#say #stop { height: 36px; padding: 0 14px 0 12px; border-radius: 999px; border: 0; background: color-mix(in srgb, var(--bad) 18%, transparent); color: #f6c4b8; font-weight: 600; font-size: 13px; }
#say #stop:hover { background: color-mix(in srgb, var(--bad) 30%, transparent); }
#say #stop .ic { width: 12px; height: 12px; background: currentColor; mask: none; border-radius: 2.5px; }

/* The card that says what the body does now. Its height does not change with its words. */
.nowcard { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; grid-template-rows: auto auto; column-gap: 12px; row-gap: 10px; align-items: center; margin: 0 16px; padding: 14px !important; min-height: 0; border: 1px solid var(--edge); border-radius: 14px; background: var(--card); }
.nowcard .badge, .statecard .badge { width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; background: var(--brand-wash); color: var(--brand); }
.nowcard .badge .ic, .statecard .badge .ic { width: 24px; height: 24px; }
.nowcard.idle .badge { background: var(--raised); color: var(--muted); }
.nowcard.waits .badge { background: color-mix(in srgb, var(--amber) 18%, transparent); color: var(--amber); }
.nowcard.trouble .badge { background: color-mix(in srgb, var(--bad) 18%, transparent); color: var(--bad); }
.nowcard .main, .statecard .main { min-width: 0; }
.nowcard .title, .statecard .title { font-size: 15px; font-weight: 650; letter-spacing: -.005em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nowcard .detail, .statecard .detail { color: var(--muted); font-size: 12.5px; }
.nowcard .detail { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-height: 1.5em; }
.nowcard .time { font: 500 15px/1 var(--mono); color: var(--soft); min-width: 3.2em; text-align: right; }
.nowcard .beside { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 6px; }
.nowcard .beside:empty { display: none; }
#side .nowcard .chip { display: inline-flex; align-items: center; gap: 6px; min-height: 26px; padding: 0 10px; border: 1px solid var(--line); border-radius: 999px; background: var(--raised); font-size: 12px; font-weight: 550; color: var(--soft); max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
#side .nowcard .chip .ic { width: 13px; height: 13px; color: var(--brand); }
@media (prefers-reduced-motion: no-preference) { .nowcard:not(.idle):not(.waits):not(.trouble) .badge .ic { animation: beat 1.4s ease-in-out infinite alternate; } }
.statecard { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; column-gap: 12px; align-items: center; margin: 0 16px; padding: 14px !important; border: 1px solid var(--edge); border-radius: 14px; background: var(--card); }
.statecard.good .badge { background: color-mix(in srgb, var(--good) 16%, transparent); color: var(--good); }
.statecard.amber .badge { background: color-mix(in srgb, var(--amber) 18%, transparent); color: var(--amber); }
.statecard.bad .badge { background: color-mix(in srgb, var(--bad) 18%, transparent); color: var(--bad); }
.statecard a, .offer a { justify-self: end; font-size: 12.5px; font-weight: 600; color: var(--owner); text-decoration: none; padding: 5px 10px; border: 1px solid var(--edge); border-radius: 8px; }
.statecard a:hover, .offer a:hover { border-color: var(--owner); }

/* Numbers a tab shows: tiles, a table, bars. */
.meter { flex: none; display: inline-block; width: 100%; height: 5px; border-radius: 3px; background: var(--edge); overflow: hidden; }
.meter i { display: block; height: 100%; border-radius: 3px; background: var(--muted); }
.meter.good i { background: var(--good); } .meter.amber i { background: var(--amber); } .meter.bad i { background: var(--bad); } .meter.brand i { background: var(--brand); }
.tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
.tile { display: grid; gap: 2px; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
.tile strong { font-size: 20px; font-weight: 650; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
.tile span { color: var(--muted); font-size: 11.5px; }
.tile.amber strong { color: #f1ce8e; } .tile.bad strong { color: #f2bcaf; }
.table { border: 1px solid var(--line); border-radius: 10px; background: var(--card); overflow: hidden; font-variant-numeric: tabular-nums; }
.table .tr { display: grid; grid-template-columns: minmax(0, 1.3fr) repeat(2, minmax(0, .8fr)) minmax(0, 1.2fr) minmax(0, .8fr); gap: 10px; align-items: center; padding: 8px 12px; font-size: 12.5px; }
.table .tr + .tr { border-top: 1px solid var(--line); }
.table .tr > span { text-align: right; color: var(--soft); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.table .tr > .name { text-align: left; color: var(--text); font-weight: 550; }
.table .th > span { color: var(--faint); font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
.table .cache { display: flex; align-items: center; justify-content: flex-end; gap: 8px; } .table .cache .meter { width: 38px; }
.bar-row { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
.bar-row .top { display: flex; justify-content: space-between; gap: 10px; font-size: 12.5px; }
.bar-row .name { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .bar-row .n { color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.gen { display: grid; grid-template-columns: 16px auto minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); font-size: 12.5px; color: var(--muted); }
.gen .ic { width: 14px; height: 14px; color: var(--faint); }
.gen code, .offer code { font: 12px/1.4 var(--mono); padding: 1px 6px; border-radius: 5px; background: var(--raised); color: var(--soft); }
.gen.current { border-color: color-mix(in srgb, var(--brand) 45%, var(--line)); } .gen.current .ic, .gen.current .state { color: var(--brand); }
.gen.never .state { color: #f2bcaf; }
.gen .n { font-variant-numeric: tabular-nums; }
.offer { display: grid; gap: 6px; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
.offer .top { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--faint); } .offer .top .ic { width: 14px; height: 14px; }
.offer .chip { padding: 1px 8px; border-radius: 999px; background: var(--raised); color: var(--soft); font-weight: 600; }
.offer .chip.good { background: color-mix(in srgb, var(--good) 18%, transparent); color: #a6d9a0; } .offer .chip.amber { background: color-mix(in srgb, var(--amber) 22%, transparent); color: #f1ce8e; } .offer .chip.bad { background: color-mix(in srgb, var(--bad) 20%, transparent); color: #f2bcaf; }
.past { display: grid; gap: 10px; }
.past-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.past-tab, .past-btn { padding: 4px 11px; border: 1px solid var(--edge); border-radius: 999px; background: var(--raised); color: var(--soft); font-size: 12.5px; cursor: pointer; }
.past-tab:hover, .past-btn:hover { background: var(--hover); }
.past-tab.on { background: var(--brand-wash); color: var(--brand); border-color: color-mix(in srgb, var(--brand) 45%, var(--line)); }
.past-tab:focus-visible, .past-btn:focus-visible, .past-link:focus-visible, .past-input:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
.past-body { display: grid; gap: 8px; }
.past-count { color: var(--muted); font-size: 12px; }
.past-card { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
.past-card.bare { border-style: dashed; }
.past-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11.5px; color: var(--muted); }
.past-when { font: 11.5px/1.5 var(--mono); color: var(--faint); }
.past-kind { padding: 0 7px; border-radius: 999px; background: var(--raised); color: var(--soft); }
.past-kind.level { color: var(--brand); } .past-kind.o-done { color: var(--good); } .past-kind.o-open, .past-kind.o-dropped { color: var(--amber); } .past-kind.o-failed, .past-kind.o-refused { color: var(--bad); }
.past-title { font-weight: 600; overflow-wrap: anywhere; }
.past-text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--soft); font-size: 12.5px; line-height: 1.6; }
#side .past-link, .past-link { margin-left: auto; min-height: 0; padding: 0; border: 0; border-radius: 0; background: none; color: var(--owner); font-size: 11.5px; cursor: pointer; text-decoration: underline; }
#side .past-link.left, .past-link.left { margin-left: 0; justify-self: start; }
.past-events { display: grid; gap: 6px; }
.past-event { display: grid; gap: 3px; padding: 7px 10px; border-left: 2px solid var(--edge); background: var(--rail); border-radius: 0 8px 8px 0; }
.past-event.at { border-left-color: var(--brand); background: var(--brand-wash); }
.past-event .past-text { font: 12px/1.55 var(--mono); max-height: 22em; overflow: auto; }
.past-kind.k-stimulus { color: var(--owner); } .past-kind.k-tool-intent, .past-kind.k-tool-result { color: var(--code); } .past-kind.k-note { color: var(--muted); }
.past-form { display: flex; flex-wrap: wrap; gap: 6px; }
.past-input { flex: 1 1 150px; min-width: 0; padding: 5px 9px; border: 1px solid var(--edge); border-radius: 8px; background: var(--rail); color: var(--text); font: inherit; font-size: 12.5px; }
.past-tally { display: flex; gap: 10px; align-items: baseline; font-size: 12.5px; } .past-tally .n { min-width: 4.5em; text-align: right; font: 12.5px/1.5 var(--mono); color: var(--text); }
.offer .ago { margin-left: auto; } .offer .what { overflow-wrap: anywhere; } .offer .meta { color: var(--muted); font-size: 12px; } .offer a { justify-self: start; }
.gh-row { display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 10px; row-gap: 2px; align-items: center; padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); color: inherit; text-decoration: none; }
.gh-row:hover { border-color: var(--edge); background: var(--raised); }
.gh-row .ic { width: 14px; height: 14px; color: var(--faint); } .gh-row .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 550; } .gh-row .meta { grid-column: 2; color: var(--muted); font-size: 12px; }
#side .body.home > .note { color: var(--faint); font-size: 12.5px; margin-top: 16px; }
.task.sub { border-style: dashed; }
#side .tabs .n.live { color: var(--brand); }
#side .tabs .n.bad { color: #fff; background: var(--red); border-radius: 999px; padding: 0 6px; font-weight: 700; }
/* What failed: a line each, all of it on opening, and a way to put it aside. */
.issue > details { border: 1px solid color-mix(in srgb, var(--red) 30%, var(--line)); border-radius: 10px; background: var(--card); overflow: hidden; }
.issue.aside > details { border-color: var(--line); opacity: .75; }
.issue summary { display: grid; grid-template-columns: 16px auto minmax(0, 1fr) auto 12px; align-items: center; column-gap: 9px; padding: 9px 12px; cursor: pointer; list-style: none; font-size: 12.5px; }
.issue summary::-webkit-details-marker { display: none; }
.issue summary:hover { background: var(--raised); }
.issue .kind { color: var(--red); } .issue.aside .kind { color: var(--faint); }
.issue .where { font-weight: 650; } .issue .gist { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .issue .ago { color: var(--faint); font-size: 11.5px; white-space: nowrap; }
.issue .more { display: grid; gap: 8px; padding: 10px 12px 12px; border-top: 1px solid var(--line); }
.issue pre { margin: 0; max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.55 var(--mono); color: var(--soft); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 9px 11px; }
.issue .meta { color: var(--faint); font-size: 12px; }
#side .acts, .issue .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
#side section > .acts { padding: 0; border: 0; }
#side .issue button:not(.copy), #side section > .acts button { min-height: 26px; padding: 0 10px; font-size: 12px; }
#side .statecard button { min-height: 30px; font-size: 12.5px; }
#foot button.issues { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; color: #ffd9cf; background: color-mix(in srgb, var(--red) 26%, transparent); }
#foot button.issues .ic { color: var(--red); }
#side .tabs { gap: 1px; padding: 0 8px; } #side .tabs button { padding: 0 9px; white-space: nowrap; }
/* With little room a tab is its icon, and the one that is shown keeps its name. */
#side { container-type: inline-size; }
@container (max-width: 640px) { #side .tabs button:not(.on) .label { display: none; } #side .tabs button:not(.on) { padding: 0 10px; } }

/* ── Colour ── What goes on has a hue (data-tone), and so has each kind of thing. */
[data-tone="violet"] { --tone: var(--violet); } [data-tone="cyan"] { --tone: var(--cyan); } [data-tone="orange"] { --tone: var(--orange); } [data-tone="pink"] { --tone: var(--pink); }
[data-tone="blue"] { --tone: var(--blue); } [data-tone="green"] { --tone: var(--green); } [data-tone="red"] { --tone: var(--red); } [data-tone="amber"] { --tone: var(--yellow); } [data-tone="gray"] { --tone: var(--gray); }
body { background: radial-gradient(1200px 600px at 70% -10%, #161b2a 0%, transparent 60%), var(--bg); }
#rail { background: linear-gradient(180deg, #121622, var(--rail) 220px); }
/* What the body does now, in its hue: the card, the word at the head, the line over the input, the dot on the face. */
.nowcard .badge { background: color-mix(in srgb, var(--tone, var(--brand)) 18%, transparent) !important; color: var(--tone, var(--brand)) !important; }
.nowcard { border-color: color-mix(in srgb, var(--tone, var(--edge)) 28%, var(--edge)); background: linear-gradient(135deg, color-mix(in srgb, var(--tone, var(--card)) 7%, var(--card)), var(--card) 60%); }
.nowcard .time { color: var(--tone, var(--soft)); }
#state.active { color: var(--tone, var(--text)); background: color-mix(in srgb, var(--tone, var(--raised)) 14%, var(--raised)); } #state.active::before { background: var(--tone, var(--brand)); }
#doing .pulse { background: var(--tone, var(--brand)); } #doing .lead { color: var(--text); }
.face.working::after { background: var(--tone, var(--brand)); }
/* Tools by what they do. */
.e-tool .kind.ic-terminal { color: var(--cyan); } .e-tool .kind.ic-file { color: var(--blue); } .e-tool .kind.ic-pencil { color: var(--orange); } .e-tool .kind.ic-search { color: var(--violet); }
.e-tool .kind.ic-eye { color: var(--pink); } .e-tool .kind.ic-agenda { color: var(--green); } .e-tool .kind.ic-change { color: var(--orange); } .e-tool .kind.ic-talk { color: var(--blue); }
.e-tool .kind.ic-memory { color: var(--pink); } .e-tool .kind.ic-worker { color: var(--violet); } .e-reasoning .kind { color: var(--violet); }
.e-tool summary:hover .kind { filter: brightness(1.15); }
.e-tool .name { color: var(--text); }
.e-tool.ok .sign { background: color-mix(in srgb, var(--good) 80%, var(--bg)); }
.steps-head { color: var(--muted); }
/* Who speaks. */
.speaker strong { color: var(--green); }
.e-owner .bubble { background: linear-gradient(135deg, color-mix(in srgb, var(--blue) 22%, var(--card)), color-mix(in srgb, var(--violet) 14%, var(--card))); border-color: color-mix(in srgb, var(--blue) 34%, transparent); }
.e-quiet .label { background: color-mix(in srgb, var(--blue) 14%, var(--raised)); color: #b9cdf0; }
.rich a, .statecard a, .offer a { color: var(--blue); }
.rich code { color: var(--code); background: color-mix(in srgb, var(--violet) 12%, var(--raised)); }
.e-notice .title .ic { color: var(--green); } .e-notice.warn .title .ic { color: var(--red); }
.e-notice code, .gen code, .offer code { color: #f3c9a8; background: color-mix(in srgb, var(--orange) 12%, var(--raised)); }
/* The list. */
#inbox button.agent .kind { color: var(--blue); }
#inbox .kind.ic-worker { color: var(--violet) !important; } #inbox .kind.ic-job { color: var(--cyan) !important; } #inbox .kind.ic-change { color: var(--orange) !important; }
#inbox .kind.ic-asks { color: var(--yellow) !important; } #inbox .kind.ic-ready { color: var(--green) !important; } #inbox .kind.ic-waiting { color: #8fa0c4 !important; } #inbox .kind.ic-open { color: var(--faint) !important; }
#inbox .working .mark { color: var(--green); }
#inbox h2 { color: var(--faint); }
/* Beside the conversation. */
#side .tabs button.on { background: color-mix(in srgb, var(--tone, var(--raised)) 13%, var(--raised)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone, var(--edge)) 35%, var(--edge)); }
#side .tabs button .ic { color: color-mix(in srgb, var(--tone, var(--muted)) 70%, var(--muted)); } #side .tabs button.on .ic { color: var(--tone, var(--brand)); }
#side .unit .kind.ic-worker { color: var(--violet); } #side .unit .kind.ic-job { color: var(--cyan); } #side .unit .kind.ic-change { color: var(--orange); }
#side .unit.working .mark { color: var(--green); background: color-mix(in srgb, var(--green) 16%, transparent); }
#side .nowcard .chip .ic.ic-worker { color: var(--violet); } #side .nowcard .chip .ic.ic-job { color: var(--cyan); }
.task.asks .top .ic, .task.asks .chip { color: var(--yellow); } .task.asks { border-color: color-mix(in srgb, var(--yellow) 40%, var(--line)); background: linear-gradient(135deg, color-mix(in srgb, var(--yellow) 7%, var(--card)), var(--card) 55%); }
.task.queued .top .ic { color: var(--green); } .task.queued .chip { background: color-mix(in srgb, var(--green) 16%, transparent); color: var(--green); }
.task.waiting .top .ic { color: #7f8fb0; } .task.waiting .chip { background: color-mix(in srgb, #7f8fb0 18%, transparent); color: #b3c0da; }
.task .next .k { color: var(--violet); }
.tile { position: relative; padding-top: 12px; } .tile .ic { position: absolute; top: 10px; right: 10px; width: 20px; height: 20px; color: var(--tone, var(--faint)); opacity: .9; }
.tile strong { color: var(--text); }
.facts dt .ic.ic-model { color: var(--violet); } .facts dt .ic.ic-folder { color: var(--blue); } .facts dt .ic.ic-generations { color: var(--orange); } .facts dt .ic.ic-now { color: var(--yellow); } .facts dt .ic.ic-usage { color: var(--cyan); }
.meter.brand i { background: linear-gradient(90deg, var(--cyan), var(--violet)); }
.gen .ic { color: var(--orange); } .gen.current { border-color: color-mix(in srgb, var(--green) 45%, var(--line)); } .gen.current .ic, .gen.current .state { color: var(--green); }
.gh-row .ic.ic-change { color: var(--orange); } .gh-row .ic.ic-talk { color: var(--blue); } .gh-row .ic.ic-generations { color: var(--violet); }
.statecard.good .badge { color: var(--green); background: color-mix(in srgb, var(--green) 16%, transparent); }
/* Where the owner writes, and the line at the bottom. */
#say #send { background: linear-gradient(135deg, var(--blue), var(--violet)); color: #0b0f1a; }
#say #send:hover { background: linear-gradient(135deg, color-mix(in srgb, var(--blue) 85%, #fff), color-mix(in srgb, var(--violet) 85%, #fff)); }
#say #send.idle { background: var(--raised); color: var(--faint); }
#say:focus-within { border-color: color-mix(in srgb, var(--blue) 60%, var(--edge)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--blue) 14%, transparent); }
#attach .ic { color: var(--cyan); }
#foot [data-segment="model"] .ic { color: var(--violet); } #foot [data-segment="workspace"] .ic { color: var(--blue); } #foot [data-segment="generations"] .ic { color: var(--orange); }
#foot [data-segment="working"] .ic { color: var(--cyan); } #foot [data-segment="usage"] .ic { color: var(--cyan); } #foot [data-segment="memory"] .ic { color: var(--pink); } #foot [data-segment="offers"] .ic { color: var(--orange); }
#foot .good { color: var(--green); } #foot .link.live .ic { color: var(--green); }
#latest .ic { color: var(--blue); }

@media (prefers-reduced-motion: no-preference) {
  #state.active::before, #doing:not(.idle) .pulse { animation: beat 1.4s ease-in-out infinite alternate; }
  .e-tool.running .sign { animation: turn .9s linear infinite; }
  .e.fresh { animation: arrive .18s ease-out; }
}
@keyframes beat { from { opacity: .35; } to { opacity: 1; } }
@keyframes turn { to { transform: rotate(360deg); } }
@keyframes arrive { from { opacity: 0; } to { opacity: 1; } }
/* Less room: what was opened lies over the conversation's right side, and the conversation keeps its width. */
@media (max-width: 1180px) {
  #app, #app.alone { grid-template-columns: 272px minmax(0, 1fr); }
  #app.alone #side { display: none; }
  #beside { display: inline-flex; }
  #side { position: absolute; inset: 0 0 0 auto; width: min(480px, 100%); z-index: 2; box-shadow: -18px 0 36px #000a; }
}
/* A phone: one place at a time. The list comes over the conversation when asked for. */
/* The report: one line for each thing that happened, with when it did at the left. */
.stretch { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.stretch .seg { display: inline-flex; padding: 3px; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); }
#side .stretch .seg button { min-height: 28px; padding: 0 12px; border: 0; border-radius: 9px; font-size: 12.5px; color: var(--muted); }
#side .stretch .seg button.on { background: var(--surface, #1b2233); color: var(--text); box-shadow: 0 0 0 1px var(--edge) inset; }
.stretch .range { color: var(--faint); font-size: 12px; margin-right: auto; }
#app.reading .tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.rline { display: grid; grid-template-columns: 78px 18px minmax(0, 1fr); column-gap: 10px; align-items: start; padding: 9px 0; border-top: 1px solid var(--line); font: 13px/1.55 var(--sans); white-space: normal; }
section > .rline:first-of-type { border-top: 0; }
.rline .when { color: var(--faint); font: 11.5px/1.9 var(--mono); white-space: nowrap; }
.rline > .ic { width: 16px; height: 16px; margin-top: 3px; color: var(--faint); }
.rline.good > .ic { color: var(--green); } .rline.bad > .ic { color: var(--red); } .rline.amber > .ic { color: var(--amber); } .rline.brand > .ic { color: var(--brand); }
.rline .main { min-width: 0; }
.rline .what { color: var(--text); overflow-wrap: anywhere; }
.rline .what:empty { display: none; }
.rline .chip { display: inline-block; margin-right: 8px; padding: 0 8px; border-radius: 999px; background: var(--raised); color: var(--soft); font-size: 11.5px; font-weight: 600; line-height: 1.7; }
.rline .chip.good { color: var(--green); } .rline .chip.bad { color: var(--red); } .rline .chip.amber { color: var(--amber); } .rline .chip.brand { color: var(--brand); }
.rline .under { margin-top: 2px; color: var(--muted); font-size: 12.5px; overflow-wrap: anywhere; }
.rline .own { display: inline-block; margin-top: 3px; padding: 0 7px; border: 1px solid var(--line); border-radius: 999px; color: var(--faint); font-size: 11px; }
.rline code { display: inline-block; margin-top: 3px; margin-right: 8px; color: var(--faint); font: 11.5px/1.5 var(--mono); }
.rline a { font-size: 12.5px; }
.rline .rich-text { font-size: 13px; color: var(--soft); }
.rline .saying summary { cursor: pointer; color: var(--text); list-style: none; overflow-wrap: anywhere; }
.rline .saying summary::-webkit-details-marker { display: none; }
.rline .saying summary::after { content: " …"; color: var(--faint); }
.rline .saying[open] summary { color: var(--faint); font-size: 12px; margin-bottom: 6px; }
.rline .saying[open] summary::after { content: ""; }

@media (max-width: 760px) {
  #app, #app.alone { grid-template-columns: minmax(0, 1fr); }
  #rail { display: none; position: absolute; inset: 0 auto 0 0; width: min(300px, 88%); z-index: 3; box-shadow: 18px 0 36px #000a; }
  #app.listed #rail { display: flex; }
  #tasks { display: inline-flex; align-items: center; min-height: 32px; padding: 0 11px; border-radius: 9px; background: transparent; border: 1px solid var(--edge); font-weight: 600; }
  .bar { gap: 10px; padding: 0 12px; } .bar h1 { flex: 1; }
  #side { width: 100%; }
  #feed { padding: 12px 12px 8px; } #dock { padding: 0 8px 8px; }
  .e-owner .bubble, .e-owner .shots { max-width: 94%; }
  #send span:not(.ic), #attach span:not(.ic), #say .hint, #beside span:not(.ic) { display: none; } #say #send { padding: 0 11px; }
  #foot { gap: 2px; padding: 4px 6px; }
  #foot [data-segment] { padding-inline: 6px; }
  #foot .fill { display: none; }
  #foot [data-segment="workspace"] { display: none; }
  #latest { bottom: 112px; }
}
`;
