/// <reference lib="dom" />
// The page's own code, which a browser runs: it draws what the server sends and sends what the
// owner does. It works nothing out about the agent: the server did, with the terminal client's
// code (keeper/web/state.ts). Bun makes this file ready for a browser when the server starts.

// A module, so that its names are its own and not the window's.
export {};

interface Span { text: string; style?: { fg?: string; bg?: string; bold?: boolean; italic?: boolean; underline?: boolean; inverse?: boolean } }
interface Item { id: string; kind: 'conversation' | 'mutation' | 'worker' | 'job'; title: string; about: string; mark: string; need: 'needs' | 'working' | 'ended' | 'resting'; stamp: string; ref?: string }
interface Segment { text: string; tone: string }
interface Frame {
  name: string; word: string; since: number | null; busy: boolean; inbox: Item[]; left: Segment[]; right: Segment[];
  first: number; entries: { id: number; rev: number; gap: number; rows: Span[][] }[];
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
/** An element with a class and what it holds. Text is always set as text: nothing the agent wrote is ever markup here. */
function el(tag: string, cls = '', ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  if (cls !== '') e.className = cls;
  for (const child of children) e.append(child);
  return e;
}

const rows = $('rows'), inbox = $('inbox'), side = $('side'), foot = $('foot'), app = $('app');
const line = $<HTMLTextAreaElement>('line'), stop = $<HTMLButtonElement>('stop');
const entries = new Map<number, HTMLElement>();
let frame: Frame | null = null;
let open: Item | null = null;
let source: EventSource | null = null;
let cols = 0;
/** The images kept for the line being typed: where each lies, and what it is called to the owner. */
let attached: { path: string; label: string }[] = [];

/** What the owner has looked at, by what each thing was then: a worker that has since done more is new again. */
const seen: Record<string, string> = JSON.parse(localStorage.getItem('teneral.seen') ?? '{}');
const look = (item: Item): void => { seen[item.id] = item.stamp; localStorage.setItem('teneral.seen', JSON.stringify(seen)); };

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try { return await r.json() as Record<string, unknown>; } catch { return { why: `the page answered ${r.status}` }; }
}

function spanOf(s: Span): HTMLElement {
  const st = s.style ?? {};
  const [fg, bg] = st.inverse ? [st.bg ?? 'ink', st.fg ?? 'paper'] : [st.fg, st.bg];
  return el('span', [fg ? `fg-${fg}` : '', bg ? `bg-${bg}` : '', st.bold ? 'b' : '', st.italic ? 'i' : '', st.underline ? 'u' : ''].filter(Boolean).join(' '), s.text);
}

function drawEntries(f: Frame): void {
  const atEnd = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 40;
  for (const [id, node] of entries) if (id < f.first) { node.remove(); entries.delete(id); }
  for (const e of f.entries) {
    const node = el('div', 'entry');
    for (let i = 0; i < e.gap; i++) node.append(el('div', 'gap'));
    for (const row of e.rows) node.append(el('div', 'row', ...(row.length === 0 ? ['​'] : row.map(spanOf))));
    const old = entries.get(e.id);
    if (old !== undefined) old.replaceWith(node);
    else {
      // Entries are numbered in the order they came: it goes before the first one that is later.
      const later = [...entries.keys()].filter((id) => id > e.id).sort((a, b) => a - b)[0];
      if (later === undefined) rows.append(node); else rows.insertBefore(node, entries.get(later)!);
    }
    entries.set(e.id, node);
  }
  if (atEnd) rows.scrollTop = rows.scrollHeight;
}

const HEADS: [string, string][] = [['needs', 'needs you'], ['working', 'working'], ['done', 'done, not looked at'], ['resting', 'resting']];
/** How a thing stands for this owner: one that ended is done until it was looked at, and rests after. */
const standing = (item: Item): string => (item.need === 'ended' ? (seen[item.id] === item.stamp ? 'resting' : 'done') : item.need);

function drawInbox(f: Frame): void {
  inbox.replaceChildren();
  for (const [key, title] of HEADS) {
    const items = f.inbox.filter((item) => standing(item) === key);
    if (items.length === 0) continue;
    inbox.append(el('h2', '', title));
    for (const item of items) {
      const dot = key === 'working' ? '⠼ ' : key === 'done' ? '● ' : key === 'resting' ? '○ ' : '';
      const button = el('button', `${key === 'done' ? 'ended' : key}${open?.id === item.id ? ' open' : ''}`,
        el('span', 'top', el('span', '', el('span', 'dot', dot), item.title), el('span', 'mark', item.mark)),
        el('span', 'about', item.about));
      button.addEventListener('click', () => { void show(item); });
      inbox.append(button);
    }
  }

  // What the terminal shows on asking, a press away.
  inbox.append(el('h2', '', 'look at'));
  for (const [label, line] of [['memory', '/memory'], ['what it cost', '/usage'], ['generations', '/generations'], ['the model', '/model'], ['offers to the species', '/offers']] as const) {
    const button = el('button', 'plain', el('span', '', label), el('span', 'mark', line));
    button.addEventListener('click', () => { void run(line); });
    inbox.append(button);
  }
}

/** Runs a command of the terminal and shows what it answered beside the conversation. */
async function run(command: string): Promise<void> {
  const answer = await post('/command', { line: command });
  open = null;
  app.classList.remove('alone');
  const lines = Array.isArray(answer.lines) ? answer.lines as string[] : [String(answer.why ?? 'nothing came back')];
  side.replaceChildren(el('header', 'bar', el('span', '', String(answer.title ?? command)), el('span', '', command)), el('div', 'body', el('div', 'text', lines.join('\n'))));
  if (frame !== null) drawInbox(frame);
}

function drawChips(): void {
  $('chips').replaceChildren(...attached.map((image, at) => {
    const chip = el('button', '', `[image ${at + 1} · ${image.label}] ×`);
    chip.setAttribute('aria-label', `Take image ${at + 1} off`);
    chip.addEventListener('click', () => { attached = attached.filter((_, i) => i !== at); drawChips(); });
    return chip;
  }));
}

/** Keeps the images among what was pasted or dropped, as the terminal keeps one. */
async function attach(files: FileList | File[]): Promise<void> {
  for (const file of [...files]) {
    if (!file.type.startsWith('image/')) continue;
    if (attached.length >= 4) { $('doing').textContent = 'A message holds at most four images.'; break; }
    const r = await fetch('/image', { method: 'POST', body: file });
    const got = await r.json() as { path?: string; label?: string; why?: string };
    if (got.path === undefined) { $('doing').textContent = `That image was not taken: ${got.why ?? 'it could not be kept'}`; continue; }
    attached.push({ path: got.path, label: got.label ?? 'image' });
    drawChips();
  }
}

function drawFoot(f: Frame): void {
  foot.replaceChildren(...f.left.map((s) => el('span', s.tone, s.text)), el('span', 'fill', ''), ...f.right.map((s) => el('span', s.tone, s.text)));
}

const clock = (ms: number): string => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function drawDoing(): void {
  const f = frame;
  const resting = f === null || f.since === null || f.word === 'resting' || f.word === 'waiting for you' || f.word === 'not running';
  $('doing').textContent = resting ? '' : `⠼ ${f.name} is ${f.word} · ${clock(Date.now() - f.since!)}${f.busy ? ' · esc to interrupt' : ''}`;
  stop.hidden = f === null || !f.busy;
  $('who').replaceChildren(el('span', 'name', f?.name ?? ''), ' · the conversation');
  $('state').textContent = f?.word ?? '';
}

/** Opens a thing from the list in the pane beside the conversation. */
async function show(item: Item): Promise<void> {
  open = item;
  look(item);
  if (frame !== null) drawInbox(frame);
  if (item.kind === 'conversation' || item.kind === 'job') { app.classList.add('alone'); open = item.kind === 'job' ? item : null; line.focus(); return; }
  app.classList.remove('alone');
  const body = el('div', 'body');
  const head = el('header', 'bar', el('span', '', item.title), el('span', '', item.about));
  const acts = el('div', 'acts');
  side.replaceChildren(head, body, acts);
  if (item.kind === 'mutation' && item.ref !== undefined) {
    const commit = item.ref;
    const got = await (await fetch(`/change?commit=${commit}`)).json() as { why?: string; subject?: string; cut?: boolean; files?: { path: string; lines: { kind: string; text: string }[] }[] };
    if (got.why !== undefined) { body.append(el('div', 'said', got.why)); return; }
    body.append(el('div', 'said', got.subject ?? ''));
    for (const file of got.files ?? []) {
      body.append(el('div', 'file', file.path));
      for (const l of file.lines) body.append(el('div', l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : l.kind === '@' ? 'hunk' : '', `${l.kind === '@' ? '' : l.kind} ${l.text}`));
    }
    if (got.cut) body.append(el('div', 'said', 'The change is longer than this page shows: read the rest with git diff.'));
    const go = el('button', 'go', `approve ${commit.slice(0, 7)}`);
    go.addEventListener('click', () => {
      void post('/command', { line: `/approve ${commit}` }).then((answer) => {
        const lines = Array.isArray(answer.lines) ? answer.lines as string[] : [String(answer.why ?? 'nothing came back')];
        side.replaceChildren(head, el('div', 'body', el('div', 'said', lines.join('\n'))));
      });
    });
    acts.append(go);
  }
  if (item.kind === 'worker' && item.ref !== undefined) {
    const got = await (await fetch(`/steps?name=${encodeURIComponent(item.ref)}`)).json() as { why?: string; lines?: { kind: string; text: string }[] };
    if (got.why !== undefined) { body.append(el('div', 'said', got.why)); return; }
    for (const l of got.lines ?? []) body.append(el('div', l.kind, `${l.kind === 'tool' ? '▪ ' : l.kind === 'told' ? 'told: ' : l.kind === 'said' ? 'said: ' : '  ✗ '}${l.text}`));
    body.scrollTop = body.scrollHeight;
    acts.remove();
  }
}

function take(f: Frame): void {
  frame = f;
  drawEntries(f);
  drawInbox(f);
  drawFoot(f);
  drawDoing();
  document.title = `${f.inbox.some((i) => i.need === 'needs') ? '● ' : ''}${f.name} · teneral`;
  // A worker that is open is read again as it goes on.
  const still = open === null ? undefined : f.inbox.find((i) => i.id === open!.id);
  if (open !== null && still === undefined) { app.classList.add('alone'); open = null; }
  else if (still !== undefined && still.kind === 'worker' && still.stamp !== open!.stamp) void show(still);
}

/** How many of the terminal's columns the conversation's pane holds. */
function measure(): number {
  const one = $('probe').getBoundingClientRect().width / 10;
  return Math.max(20, Math.floor((rows.clientWidth - 32) / (one || 8)));
}

function connect(): void {
  cols = measure();
  source?.close();
  for (const node of entries.values()) node.remove();
  entries.clear();
  source = new EventSource(`/events?cols=${cols}`);
  source.onmessage = (m) => { try { take(JSON.parse(m.data as string) as Frame); } catch { /* a frame that cannot be read is passed over */ } };
}

let resized: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => { clearTimeout(resized); resized = setTimeout(() => { if (measure() !== cols) connect(); }, 200); });
setInterval(drawDoing, 1000);

function send(): void {
  const text = line.value;
  if (text.trim() === '' && attached.length === 0) return;
  line.value = '';
  line.style.height = '';
  // A slash and a word of small letters is a command, as at the terminal; two slashes send a line that begins with one.
  if (attached.length === 0 && /^\/[a-z]+( .*)?$/.test(text.trim())) { void run(text.trim()); return; }
  const images = attached.map((image) => image.path);
  attached = [];
  drawChips();
  void post('/say', { text: text.startsWith('//') ? text.slice(1) : text, images });
}
line.addEventListener('paste', (e) => {
  const files = e.clipboardData?.files;
  if (files !== undefined && [...files].some((file) => file.type.startsWith('image/'))) { e.preventDefault(); void attach(files); }
});
const talk = $('talk');
talk.addEventListener('dragover', (e) => { e.preventDefault(); talk.classList.add('over'); });
talk.addEventListener('dragleave', () => { talk.classList.remove('over'); });
talk.addEventListener('drop', (e) => { e.preventDefault(); talk.classList.remove('over'); if (e.dataTransfer !== null) void attach(e.dataTransfer.files); });
line.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) { e.preventDefault(); send(); }
});
line.addEventListener('input', () => { line.style.height = ''; line.style.height = `${line.scrollHeight}px`; });
$('say').addEventListener('submit', (e) => { e.preventDefault(); send(); });
stop.addEventListener('click', () => { void post('/interrupt', {}); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && frame?.busy) void post('/interrupt', {}); });

app.classList.add('alone');
connect();
line.focus();
