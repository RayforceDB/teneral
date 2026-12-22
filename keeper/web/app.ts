/// <reference lib="dom" />
// The page's own code, which a browser runs: it draws what the server sends and sends what the
// owner does. It works nothing out about the agent: the server did, with the terminal client's
// code (keeper/web/state.ts). Bun makes this file ready for a browser when the server starts.
//
// Three places: the list of what there is to look at, the conversation, and what was opened from
// the list. The conversation is never replaced: what is opened lies beside it (over it, with
// little room), so a line being typed and where the conversation was read to stay as they were.

import { modelEditor } from "./model-editor";
import { pastBrowser } from "./past-browser";
import { renderRichText } from './rich-text';
import type { IconName } from './icons';
import type { Segment } from "./state";
// A module, so that its names are its own and not the window's.
import type { Activity, Frame, Item, Shown, ShownTool, Task } from './state';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
/** An element with a class and what it holds. Text is always set as text: nothing the agent wrote is ever markup here. */
function el(tag: string, cls = '', ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  if (cls !== '') e.className = cls;
  for (const child of children) e.append(child);
  return e;
}
/** An icon, in the colour of the text it stands in. Decoration: what it says is said in words beside it. */
function ic(name: IconName, cls = ''): HTMLElement {
  const i = el('span', `ic ic-${name}${cls === '' ? '' : ` ${cls}`}`);
  i.setAttribute('aria-hidden', 'true');
  return i;
}
/** A small button that copies what `text` gives when pressed, and says that it did. */
function copier(text: () => string): HTMLButtonElement {
  const b = button('copy', '', () => {
    void navigator.clipboard.writeText(text()).then(() => { b.classList.add('done'); b.title = 'Copied'; setTimeout(() => { b.classList.remove('done'); b.title = 'Copy'; }, 1200); }).catch(() => { b.title = 'It could not be copied'; });
  });
  b.title = 'Copy';
  b.setAttribute('aria-label', 'Copy');
  b.append(ic('copy'), ic('check'));
  return b;
}
/** How long ago, as a person says it. */
function ago(at: number | null, now: number): string {
  if (at === null) return '';
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

function button(cls: string, label: string, act: () => void): HTMLButtonElement {
  const b = el('button', cls, label) as HTMLButtonElement;
  b.type = 'button';
  b.addEventListener('click', act);
  return b;
}

const rows = $('rows'), feed = $('feed'), inbox = $('inbox'), side = $('side'), foot = $('foot'), app = $('app'), latest = $('latest');
const line = $<HTMLTextAreaElement>('line'), stop = $<HTMLButtonElement>('stop'), tasks = $<HTMLButtonElement>('tasks');
const entries = new Map<number, HTMLElement>();
let frame: Frame | null = null;
/** What is open beside the conversation: a thing from the list, or what a command answered (then `open` is null and the place is not `alone`). */
let open: Item | null = null;
/** What the list had focus on when a thing was opened: where focus goes back to. */
let opener: string | null = null;
/** What the line being typed is about, when the owner asked to speak of a thing from the list. */
let about: Item | null = null;
let source: EventSource | null = null;
/** The images kept for the line being typed: where each lies, and what it is called to the owner. */
let attached: { path: string; label: string }[] = [];

/** What the owner has looked at, by what each thing was then: a worker that has since done more is new again. */
const seen: Record<string, string> = JSON.parse(localStorage.getItem('teneral.seen') ?? '{}');
const look = (item: Item): void => { seen[item.id] = item.stamp; localStorage.setItem('teneral.seen', JSON.stringify(seen)); };
/** A line being typed outlives the page being loaded again in the same tab. */
const DRAFT = 'teneral.draft';
const keepDraft = (): void => { try { if (line.value === '') sessionStorage.removeItem(DRAFT); else sessionStorage.setItem(DRAFT, line.value); } catch { /* kept in the page alone */ } };
const fit = (): void => { line.style.height = ''; line.style.height = `${line.scrollHeight}px`; };
const narrow = (): boolean => matchMedia('(max-width: 1100px)').matches;

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try { return await r.json() as Record<string, unknown>; } catch { return { why: `the page answered ${r.status}` }; }
}
const linesOf = (answer: Record<string, unknown>): string[] => (Array.isArray(answer.lines) ? answer.lines as string[] : [String(answer.why ?? 'nothing came back')]);

const editModel = modelEditor((line) => post('/command', { line }));
window.addEventListener("workspace:model", editModel);

/** What the agent answered, as rich text; where it cannot be drawn so, as it was written. */
function rich(text: string): HTMLElement {
  try {
    const drawn = renderRichText(text);
    drawn.classList.add('rich');
    return drawn;
  } catch { return el('div', 'as-written', text); }
}

const two = (n: number): string => String(n).padStart(2, '0');
const hour = (at: number): string => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const dayKey = (at: number): string => { const d = new Date(at); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
function dayName(at: number): string {
  const d = new Date(at), today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
}
/** How long a step took, as a person says it. */
function took(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}m ${two(Math.round((ms % 60_000) / 1000))}s`;
}

const SIGN: Record<ShownTool['status'], string> = { ok: '✓', failed: '✕', 'cut short': '!', running: '' };
/** The icon of a tool, by what it does. */
function toolIcon(name: string): IconName {
  if (/^(bash|script|jobs)$/.test(name)) return 'terminal';
  if (/^(read|open)$/.test(name)) return 'file';
  if (/^(write|edit)$/.test(name)) return 'pencil';
  if (/^(recall|timeline|about|code)/.test(name)) return 'search';
  if (/^(look)/.test(name)) return 'eye';
  if (/^(work|intend|done|allowed)$/.test(name)) return 'agenda';
  if (name === 'mutate') return 'change';
  if (/^(send|chat|zulip|mail|rayboard)/.test(name)) return 'talk';
  if (/^(know|outdated|forget|lesson|skill)/.test(name)) return 'memory';
  if (/^(subagent|worker|peek)/.test(name)) return 'worker';
  return 'wrench';
}

/** A call's arguments as they are read: each by its name, a text as it was written and not as JSON quotes it. */
function given(args: string): HTMLElement[] {
  let parsed: unknown;
  try { parsed = JSON.parse(args); } catch { return [el('pre', '', args)]; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length === 0) return [el('pre', '', args)];
  return Object.entries(parsed).map(([name, value]) => el('div', 'arg', el('span', 'key', name), el('pre', '', typeof value === 'string' ? value : JSON.stringify(value, null, 2))));
}

/** One step the agent took: a line, and on opening everything of it that is kept. */
function toolNode(t: ShownTool, wasOpen: boolean): HTMLElement {
  const more = el('div', 'more');
  const args = el('div', 'args', el('pre', '', t.args)), output = t.output === '' ? el('div', 'none', t.status === 'running' ? 'Still running.' : 'Nothing came back.') : el('pre', '', t.output);
  more.append(el('div', '', el('h4', '', 'Called with', copier(() => [...args.querySelectorAll('pre')].map((pre) => pre.textContent ?? '').join('\n'))), args), el('div', '', el('h4', '', t.status === 'failed' ? 'It failed with' : 'It returned', ...(t.output === '' ? [] : [copier(() => output.textContent ?? '')])), output));
  const sign = el('span', 'sign', SIGN[t.status]);
  sign.title = t.status;
  const details = el('details', '', el('summary', '', ic(toolIcon(t.name), 'kind'), el('span', 'name', t.name), el('span', 'gist', t.args.replace(/\s+/g, ' ')), el('span', 'took', t.status === 'running' ? 'running' : t.status === 'cut short' ? 'cut short' : took(t.ms)), sign, ic('chevron', 'turn')), more) as HTMLDetailsElement;
  if (t.ms !== null) details.dataset.ms = String(t.ms);
  // What the line shows is cut for the line; opened, the call is asked for whole.
  let asked = false;
  const whole = (): void => {
    if (asked || !details.open || t.call === '') return;
    asked = true;
    void fetch(`/call?id=${encodeURIComponent(t.call)}`).then((r) => (r.ok ? r.json() as Promise<{ args?: string; output?: string | null }> : null)).then((got) => {
      if (got === null) return;
      if (typeof got.args === 'string' && got.args !== '') args.replaceChildren(...given(got.args));
      if (typeof got.output === 'string' && got.output !== '' && output.tagName === 'PRE') output.textContent = got.output;
    }).catch(() => { asked = false; });
  };
  details.addEventListener('toggle', whole);
  if (wasOpen) { details.open = true; whole(); }
  return details;
}

/** The pictures that came with a message: each small, and whole in a tab of its own when pressed. */
function shots(images: { path: string; label: string }[], what: string): HTMLElement {
  return el('div', 'shots', ...images.map((image) => {
    if (image.label === 'not kept any more') return el('span', 'gone', 'An image that is not kept any more');
    const link = el('a') as HTMLAnchorElement, img = el('img') as HTMLImageElement;
    link.href = img.src = `/kept?path=${encodeURIComponent(image.path)}`;
    link.target = '_blank'; link.rel = 'noreferrer';
    link.title = image.label;
    img.alt = `${what}: ${image.label}`; img.loading = 'lazy';
    link.append(img);
    return link;
  }));
}

/** One entry of the conversation, as what it is. `old` is the node it takes the place of: what the owner had opened stays open. */
function draw(x: Frame['entries'][number], f: Frame, old: HTMLElement | undefined): HTMLElement {
  const e: Shown = x.e;
  const node = el('div', `e e-${e.kind}`);
  node.dataset.kind = e.kind;
  if (x.at !== null) node.dataset.at = String(x.at);
  if (x.open) node.classList.add('own');
  const wasOpen = old?.querySelector('details')?.hasAttribute('open') ?? false;
  switch (e.kind) {
    case 'owner': {
      if (e.state !== undefined) node.classList.add('waits');
      if (e.images.length > 0) node.append(shots(e.images, 'An image you sent'));
      if (e.text !== '') node.append(el('div', 'bubble', e.text));
      const state = e.state === 'held' ? 'kept here until it can be read' : e.state === 'pending' ? 'on its way' : e.state === 'queued' ? `${f.name} has not read this yet` : '';
      node.append(el('div', 'meta', ...(e.via !== undefined ? [el('span', '', `by ${e.via}`)] : e.elsewhere ? [el('span', '', 'from another terminal')] : []), ...(state === '' ? [] : [el('span', 'state', state)]), ...(x.at === null ? [] : [el('span', 'when', hour(x.at))])));
      break;
    }
    case 'reply':
      if (e.aside) node.classList.add('aside');
      node.append(rich(e.text));
      break;
    case 'reasoning': {
      const details = el('details', '', el('summary', '', ic('thought', 'kind'), el('span', 'name', 'Reasoning'), el('span', 'gist', e.text.replace(/\s+/g, ' ')), ic('chevron', 'turn')), el('div', 'more', e.text)) as HTMLDetailsElement;
      details.open = wasOpen;
      node.append(details);
      break;
    }
    case 'tool':
      node.classList.add(e.status === 'cut short' ? 'cut' : e.status);
      node.append(toolNode(e, wasOpen));
      break;
    case 'notice':
      if (e.tone === 'warn') node.classList.add('warn');
      if (e.lead === '' && e.body === '') node.classList.add('line');
      node.append(el('div', 'title', ic(e.tone === 'warn' ? 'alert' : 'check'), el('span', '', sentence(e.title)), ...(e.move === undefined ? [] : [el('code', '', e.move[0]), el('span', 'to', '→'), el('code', '', e.move[1])]), ...(x.at === null ? [] : [el('span', 'when', hour(x.at))])));
      if (e.lead !== '') node.append(el('div', 'said', e.lead));
      if (e.body !== '') node.append(el('pre', '', e.body));
      break;
    case 'quiet': {
      // One line of what woke the agent; a click shows all of it.
      const text = button('text', e.text.replace(/\s+/g, ' '), () => { const wide = node.classList.toggle('wide'); text.textContent = wide ? e.text : e.text.replace(/\s+/g, ' '); });
      text.title = 'Show all of it';
      if (old?.classList.contains('wide')) { node.classList.add('wide'); text.textContent = e.text; }
      node.append(el('span', 'label', e.label), text, ...(x.at === null ? [] : [el('span', 'when', hour(x.at))]));
      if (e.images !== undefined && e.images.length > 0) node.append(shots(e.images, 'An image that came with it'));
      break;
    }
    case 'warning': case 'note':
      node.textContent = e.text;
      break;
    case 'page':
      node.append(el('h3', '', e.title), ...e.text.map((paragraph) => el('p', '', paragraph)), ...e.tools.map((t) => { const step = el('div', `e e-tool first-step last-step ${t.status === 'cut short' ? 'cut' : t.status}`, toolNode(t, false)); return step; }));
      break;
  }
  return node;
}

const atEnd = (pane: HTMLElement): boolean => pane.scrollHeight - pane.scrollTop - pane.clientHeight < 60;
/** Whether the conversation is held at its end: so until the owner scrolls away, and again once they come back. What grows under it (a picture loading, a step opened, a font arriving) keeps it there. */
let pinned = true;
const toEnd = (): void => { pinned = true; rows.scrollTop = rows.scrollHeight; latest.hidden = true; };

/** What stands between entries and belongs to none: the day a stretch began on, and who speaks when the agent takes its turn. */
const heads = new Map<number, HTMLElement>(), days = new Map<number, HTMLElement>(), counts = new Map<number, HTMLElement>();
const STEPS = new Set(['tool', 'reasoning']), AGENT = new Set(['reply', 'tool', 'reasoning']);

/** Sets what depends on an entry's neighbours: steps in a row are one block, a turn of the agent's is headed by its name, a new day is said. */
function arrange(f: Frame): void {
  const ids = [...entries.keys()].sort((a, b) => a - b);
  let before: HTMLElement | null = null, day = '';
  /** The block of steps being gone through: its first entry, and what is counted of it so far. */
  type Block = { id: number; n: number; ms: number; failed: number; running: boolean };
  let block = null as Block | null;
  const blocks: Block[] = [];
  const put = (kept: Map<number, HTMLElement>, id: number, want: boolean, make: () => HTMLElement, at: HTMLElement): void => {
    const have = kept.get(id);
    if (!want) { have?.remove(); kept.delete(id); return; }
    if (have === undefined) { const made = make(); kept.set(id, made); feed.insertBefore(made, at); }
  };
  for (const id of ids) {
    const node = entries.get(id)!, kind = node.dataset.kind ?? '', prior = before?.dataset.kind ?? '';
    const at = Number(node.dataset.at ?? NaN), today = Number.isFinite(at) ? dayKey(at) : day;
    const newDay = today !== '' && today !== day;
    const step = STEPS.has(kind);
    node.classList.toggle('first-step', step && (!STEPS.has(prior) || newDay));
    if (before !== null && STEPS.has(prior)) before.classList.toggle('last-step', !step || newDay);
    if (step) {
      if (node.classList.contains('first-step') || block === null) { block = { id, n: 0, ms: 0, failed: 0, running: false }; blocks.push(block); }
      if (kind === 'tool') {
        block.n += 1;
        block.ms += Number(node.querySelector<HTMLElement>('details')?.dataset.ms ?? 0);
        if (node.classList.contains('failed') || node.classList.contains('cut')) block.failed += 1;
        if (node.classList.contains('running')) block.running = true;
      }
    } else block = null;
    const speaks = AGENT.has(kind) && !node.classList.contains('own') && (!AGENT.has(prior) || newDay);
    // The head stands right before its entry, and the day before the head.
    put(heads, id, speaks, () => el('div', 'speaker', el('span', 'face'), el('strong', '', f.name), ...(Number.isFinite(at) ? [el('span', 'when', hour(at))] : [])), counts.get(id) ?? node);
    put(days, id, newDay, () => el('div', 'day', dayName(at)), heads.get(id) ?? counts.get(id) ?? node);
    before = node; day = today;
  }
  if (before !== null && STEPS.has(before.dataset.kind ?? '')) before.classList.add('last-step');
  // Over a block of several steps: how many they were and how long they took together.
  const counted = new Set<number>();
  for (const b of blocks) {
    if (b.n < 2) continue;
    counted.add(b.id);
    const text = `${b.n} steps${b.running ? ' · running' : b.ms > 0 ? ` · ${took(b.ms)}` : ''}${b.failed > 0 ? ` · ${b.failed} failed` : ''}`;
    let head = counts.get(b.id);
    if (head === undefined) { head = el('div', 'steps-head'); counts.set(b.id, head); feed.insertBefore(head, entries.get(b.id)!); }
    if (head.textContent !== text) head.textContent = text;
    head.classList.toggle('bad', b.failed > 0);
  }
  for (const [id, node] of counts) if (!counted.has(id) || !entries.has(id)) { node.remove(); counts.delete(id); }
  for (const kept of [heads, days]) for (const [id, node] of kept) if (!entries.has(id)) { node.remove(); kept.delete(id); }
}

function drawEntries(f: Frame): void {
  const end = pinned;
  const first = entries.size === 0;
  if (f.reset) {
    const present = new Set(f.entries.map(e => e.id));
    for (const [id, node] of entries) if (!present.has(id)) { node.remove(); entries.delete(id); }
  }
  for (const id of f.removed ?? []) { entries.get(id)?.remove(); entries.delete(id); }
  for (const [id, node] of entries) if (id < f.first) { node.remove(); entries.delete(id); }
  for (const e of f.entries) {
    const old = entries.get(e.id);
    const node = draw(e, f, old);
    if (old !== undefined) old.replaceWith(node);
    else {
      if (!first) node.classList.add('fresh');
      // Entries are numbered in the order they came: it goes before the first one that is later.
      const later = [...entries.keys()].filter((id) => id > e.id).sort((a, b) => a - b)[0];
      if (later === undefined) feed.append(node); else feed.insertBefore(node, days.get(later) ?? heads.get(later) ?? counts.get(later) ?? entries.get(later)!);
    }
    entries.set(e.id, node);
  }
  if (f.entries.length > 0 || (f.removed ?? []).length > 0 || f.reset) arrange(f);
  if (end || first) toEnd();
  else if (f.entries.length > 0) latest.hidden = false;
}

const HEADS: [string, string][] = [['needs', 'Needs you'], ['working', 'Working'], ['done', 'Done, not looked at'], ['resting', 'Resting']];
const STANDS: Record<string, string> = Object.fromEntries(HEADS);
/** How a thing stands for this owner: one that ended is done until it was looked at, and rests after. */
const standing = (item: Item): string => (item.need === 'ended' ? (seen[item.id] === item.stamp ? 'resting' : 'done') : item.need);
const tone = (key: string): string => (key === 'done' ? 'ended' : key);
const NOUN: Record<Item['kind'], string> = { conversation: 'conversation', worker: 'worker', job: 'job' };

let inboxView = '';
/** The one row of the list that Tab stops at: the arrow keys go through the rest. */
let roving = 'conversation';
const railRows = (): HTMLElement[] => [...inbox.querySelectorAll<HTMLElement>('button')];

function drawInbox(f: Frame): void {
  const agent = f.inbox.find((item) => item.kind === 'conversation');
  const rest = f.inbox.filter((item) => item.kind !== 'conversation');
  const grouped = HEADS.map(([key, title]) => ({ key, title, items: rest.filter((item) => standing(item) === key) }));
  const view = JSON.stringify([open?.id, agent && [agent.title, agent.mark, agent.need], grouped.map(({ items }) => items.map(({ id, title, about, mark }) => [id, title, about, mark])), f.agenda.slice(0, 12).map((t) => [t.mark, t.status, t.text])]);
  if (view === inboxView) return;
  inboxView = view;
  const active = inbox.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.item : undefined;
  const scroll = inbox.scrollTop;
  inbox.replaceChildren();
  const row = (item: Item, key: string, cls = ''): HTMLElement => {
    const b = button(`${tone(key)}${cls}${open?.id === item.id ? ' open' : ''}`, '', () => {
      const latest = frame?.inbox.find(({ id }) => id === item.id);
      if (latest !== undefined) void show(latest);
    });
    b.append(ic(item.kind === 'conversation' ? 'talk' : item.kind, 'kind'), el('span', 'title', item.kind === 'conversation' ? 'Conversation' : item.title), el('span', 'mark', item.kind === 'conversation' ? '' : item.mark));
    b.dataset.item = item.id;
    b.title = `${item.title} · ${item.about} · ${item.mark}`;
    if (open?.id === item.id) b.setAttribute('aria-current', 'true');
    return b;
  };
  if (agent !== undefined) inbox.append(row(agent, agent.need, ' agent'));
  for (const { key, title, items } of grouped) {
    if (items.length === 0) continue;
    inbox.append(el('h2', '', title, el('span', '', String(items.length))));
    for (const item of items) inbox.append(row(item, key));
  }
  if (f.agenda.length > 0) {
    inbox.append(el('h2', '', 'Agenda', el('span', '', String(f.agenda.length))));
    for (const t of f.agenda.slice(0, 12)) {
      const b = button(`task ${t.status === 'asks' ? 'needs' : t.status === 'queued' ? 'working' : 'resting'}`, '', () => { void pick(t.status === 'asks' ? 'now' : 'work'); });
      b.append(ic(t.status === 'queued' ? 'ready' : t.status, 'kind'), el('span', 'title', t.text), el('span', 'mark', t.status === 'asks' ? 'asks you' : t.status === 'open' ? '' : t.status === 'queued' ? 'ready' : 'waits'));
      b.title = `${t.mark} · ${t.text}`;
      b.dataset.item = `task:${t.mark}`;
      inbox.append(b);
    }
  }
  const all = railRows();
  if (!all.some((b) => b.dataset.item === roving)) roving = all[0]?.dataset.item ?? 'conversation';
  for (const b of all) b.tabIndex = b.dataset.item === roving ? 0 : -1;
  inbox.scrollTop = scroll;
  if (active !== undefined) (all.find((b) => b.dataset.item === active) ?? all.find((b) => b.tabIndex === 0))?.focus();
  const needs = f.inbox.filter((item) => item.need === 'needs').length;
  const label = needs > 0 ? `Tasks, ${needs} need${needs === 1 ? 's' : ''} you` : 'Tasks';
  if (tasks.textContent !== label) tasks.textContent = label;
}
const railRow = (id: string | null): HTMLElement | undefined => railRows().find((b) => b.dataset.item === id);
function listed(on: boolean): void {
  app.classList.toggle('listed', on);
  tasks.setAttribute('aria-expanded', String(on));
}

// ── What was opened from the list ──

/** The place beside the conversation, empty but for its head: what it is, and the way back. */
function pane(kind: string, title: string): { lead: HTMLElement; body: HTMLElement; acts: HTMLElement; head: HTMLElement } {
  const heading = el('h2', '', title);
  heading.tabIndex = -1;
  const lead = el('div', 'lead', heading), body = el('div', 'body'), acts = el('div', 'acts');
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', title);
  side.dataset.mode = 'item';
  side.replaceChildren(el('header', 'bar', el('span', '', kind), button('', 'Back', () => closeSide(false))), lead, body, acts);
  app.classList.remove('alone');
  listed(false);
  return { lead, body, acts, head: heading };
}

// ── What stands beside the conversation when nothing is opened: what goes on now, and the agenda ──

type Tab = 'now' | '/report' | 'work' | 'workers' | 'issues' | '/offers' | '/memory' | '/usage' | '/generations';
const TABS: [Tab, string][] = [['now', 'Now'], ['/report', 'Report'], ['work', 'Agenda'], ['workers', 'Workers'], ['issues', 'Issues'], ['/offers', 'GitHub'], ['/memory', 'Memory'], ['/usage', 'Usage'], ['/generations', 'Generations']];
/** The tabs drawn from what every frame says; the others ask the server when shown. */
const LIVE = new Set<Tab>(['now', 'work', 'workers', 'issues']);
let tab: Tab = 'now';
/** What a tab that asks the server last answered, by the tab. */
const views = new Map<Tab, Record<string, unknown>>();

const STATUS: Record<Task['status'], string> = { asks: 'Waits for you', queued: 'Ready', waiting: 'Waiting', open: 'Open' };
function taskNode(t: Task, now: number): HTMLElement {
  const node = el('article', `task ${t.status}`, el('div', 'top', ic(t.status === 'queued' ? 'ready' : t.status), el('span', 'chip', STATUS[t.status]), el('span', 'mark', t.mark), ...(t.own ? [el('span', 'own', 'its own idea')] : []), el('span', 'ago', ago(t.at, now))), el('div', 'what', t.text));
  if (t.next !== '') node.append(el('div', 'next', el('span', 'k', 'Next'), t.next));
  const write = (text: string): void => { if (line.value === '') line.value = text; fit(); line.focus(); };
  node.append(el('div', 'acts', button(t.status === 'asks' ? 'go' : '', t.status === 'asks' ? 'Answer' : 'Ask about it', () => write(t.status === 'asks' ? `${t.mark}: ` : `About ${t.mark} (${t.text.slice(0, 60)}${t.text.length > 60 ? '…' : ''}): `))));
  return node;
}
/** A worker or a job as a card: what it is, what it was given, how it stands. */
function unitNode(i: Item, f: Frame): HTMLElement {
  const b = button(`unit ${i.need === 'needs' ? 'needs' : i.need === 'working' ? 'working' : 'ended'}`, '', () => { void show(i); });
  b.append(ic(i.kind === 'worker' ? 'worker' : 'job', 'kind'), el('span', 'title', i.title), el('span', 'mark', i.kind === 'job' ? 'running' : i.mark));
  const line2 = i.kind === 'worker' ? [i.worker?.who, i.worker?.tier, i.worker !== undefined && i.worker.turns > 0 ? `${i.worker.turns} turn${i.worker.turns === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ') : '';
  if (line2 !== '') b.append(el('span', 'sub', line2));
  const what = i.kind === 'worker' ? i.worker?.task ?? '' : i.runs?.command.replace(/\s+/g, ' ') ?? '';
  if (what !== '') b.append(el('span', i.kind === 'job' ? 'cmd' : 'task-text', what));
  return b;
}
const section = (title: string, count: number | null, ...children: HTMLElement[]): HTMLElement => el('section', '', el('h3', '', title, ...(count === null ? [] : [el('span', '', String(count))])), ...children);
const TAB_ICON: Record<Tab, IconName> = { now: 'now', '/report': 'file', work: 'agenda', workers: 'worker', issues: 'alert', '/memory': 'memory', '/usage': 'usage', '/generations': 'generations', '/offers': 'github' };
const TAB_TONE: Record<Tab, string> = { now: 'amber', '/report': 'cyan', work: 'green', workers: 'violet', issues: 'red', '/offers': 'orange', '/memory': 'pink', '/usage': 'cyan', '/generations': 'blue' };
const FACT: Record<string, [string, IconName]> = { model: ['Model', 'model'], workspace: ['Lives in', 'folder'], generations: ['Generation', 'generations'], cache: ['Last request', 'now'], usage: ['Size of it', 'usage'] };

const count = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n));
const percent = (share: number): string => `${Math.round(share * 100)}%`;
/** A bar filled to `share` of its width: a share is read faster so than as a number. */
function meter(share: number, tone = ''): HTMLElement {
  const fill = el('i');
  fill.style.width = `${Math.max(0, Math.min(100, share * 100))}%`;
  return el('span', `meter ${tone}`, fill);
}
const tile = (value: string, label: string, icon: IconName, hue: string, tone = ''): HTMLElement => { const t = el('div', `tile ${tone}`, ic(icon), el('strong', '', value), el('span', '', label)); t.dataset.tone = hue; return t; };
type Spent = { name: string; requests: number; input: number; cached: number; output: number };

/** What a tab that asks the server shows, part by part, from what the server answered. */
function viewParts(which: Tab, got: Record<string, unknown>, now: number): [string, () => HTMLElement][] {
  if (which === '/report') return reportParts(got as unknown as Report, now);
  if (which === '/usage') {
    const spans = (got.spans ?? []) as Spent[], sources = (got.sources ?? []) as (Spent & { stimuli?: number; missingUsage?: number; uncached?: number })[];
    const most = Math.max(1, ...sources.map((x) => x.input + x.output));
    return [
      ['spans', () => section('What the requests cost', null, el('div', 'table', el('div', 'tr th', el('span', '', ''), el('span', '', 'requests'), el('span', '', 'read'), el('span', '', 'from cache'), el('span', '', 'written')),
        ...spans.map((x) => el('div', 'tr', el('span', 'name', x.name), el('span', '', count(x.requests)), el('span', '', count(x.input)), el('span', 'cache', x.input > 0 ? percent(x.cached / x.input) : '—', ...(x.input > 0 ? [meter(x.cached / x.input, x.cached / x.input >= 0.7 ? 'good' : x.cached / x.input < 0.3 ? 'bad' : 'amber')] : [])), el('span', '', count(x.output))))))],
      ['sources', () => section('Reported usage by source (last 24 hours)', null, ...(sources.length === 0 ? [el('div', 'empty', ic('usage'), 'No source activity was reported in the last day.')] : sources.map((x) => el('div', 'bar-row', el('div', 'top', el('span', 'name', x.name), el('span', 'n', `${x.stimuli ?? "—"} stimuli · ${x.requests} measured requests · ${x.missingUsage ?? "—"} missing usage · ${x.cached} cached input · ${x.uncached ?? x.input - x.cached} uncached input · ${x.output} output`)), meter((x.input + x.output) / most, 'brand')))))],
    ];
  }
  if (which === '/generations') {
    const list = (got.list ?? []) as { commit: string; readyAt: number | null; replies: number; current: boolean }[];
    return [['list', () => section('The generations it has lived in', list.length, ...list.map((g) => el('div', `gen${g.current ? ' current' : ''}${g.readyAt === null ? ' never' : ''}`, ic('generations'), el('code', '', g.commit.slice(0, 7)), el('span', 'state', g.current ? 'running now' : g.readyAt === null ? 'never became ready' : `ready ${ago(g.readyAt, now)}`), el('span', 'n', `${count(g.replies)} repl${g.replies === 1 ? 'y' : 'ies'}`))))]];
  }
  if (which === '/memory') {
    const m = got as { state: string; reasons: string[]; remembered: number; waiting: number; quarantined: number; overdue: number; facts: number; intentions: number; exam: { at: number; recall: { questions: number; share: number } | null; plain: { questions: number; share: number } | null; told: { questions: number; share: number } | null; led?: { questions: number; share: number } | null } | null; lines: string[] };
    const tone = m.state === 'well' ? 'good' : m.state === 'behind' ? 'amber' : 'bad';
    const sat = (label: string, part: { questions: number; share: number } | null): HTMLElement[] => (part === null ? [] : [el('div', 'bar-row', el('div', 'top', el('span', 'name', label), el('span', 'n', `${percent(part.share)} of ${part.questions}`)), meter(part.share, part.share >= 0.7 ? 'good' : part.share < 0.4 ? 'bad' : 'amber'))]);
    return [
      ['state', () => el('div', `statecard ${tone}`, el('span', 'badge', ic('memory')), el('div', 'main', el('div', 'title', `Memory is ${m.state}`), el('div', 'detail', m.reasons.length === 0 ? 'Every finished episode is remembered.' : sentence(m.reasons.join('; ')))))],
      ['tiles', () => el('div', 'tiles', tile(count(m.remembered), 'episodes remembered', 'memory', 'pink'), tile(count(m.waiting), 'waiting to be', 'waiting', 'blue', m.waiting > 0 ? 'amber' : ''), tile(count(m.quarantined), 'could not be formed', 'alert', 'red', m.quarantined > 0 ? 'bad' : ''), tile(count(m.facts), 'facts held', 'file', 'cyan'), tile(count(m.intentions), 'intentions open', 'agenda', 'green'), tile(count(m.overdue), 'overdue', 'clock', 'amber', m.overdue > 0 ? 'amber' : ''))],
      ...(m.exam === null ? [] : [['exam', () => section(`Its last exam, ${ago(m.exam!.at, now)}`, null, ...sat('Found by recall', m.exam!.recall), ...sat('Found by the words as they stand', m.exam!.plain), ...sat('Told by the memories themselves', m.exam!.told), ...sat('Led to the answer with its own questions left out', m.exam!.led ?? null))] as [string, () => HTMLElement]]),
      // Its past as it is shown to the agent itself, asked of the running body.
      ['past', () => pastBrowser()],
      ['lines', () => section('As the terminal says it', null, el('div', 'text', m.lines.join('\n')))],
    ];
  }
  const list = (got.list ?? []) as { state?: string; what: string; ok: boolean; commit: string; title: string; at: number; branch?: string; pr?: number; files: number; outside: number; url?: string; withdrawn?: string }[];
  const gh = frame?.github ?? { login: null, seen: [] };
  const link = (href: string, ...children: (Node | string)[]): HTMLAnchorElement => { const a = el('a', '', ...children) as HTMLAnchorElement; a.href = href; a.target = '_blank'; a.rel = 'noreferrer'; return a; };
  return [['account', () => el('div', `statecard ${gh.login === null ? 'amber' : 'good'}`, el('span', 'badge', ic('github')), el('div', 'main', el('div', 'title', gh.login === null ? 'It has no account on GitHub' : gh.login), el('div', 'detail', gh.login === null ? './one setup github signs it in to an account of its own.' : 'What it pushes, opens and writes on GitHub appears under this account.')), ...(gh.login === null ? [] : [link(`https://github.com/${gh.login}`, 'Profile')]))],
    ['seen', () => section('What it was told of on GitHub', gh.seen.length, ...(gh.seen.length === 0 ? [el('div', 'empty', ic('eye'), 'Nothing has reached it from GitHub lately.')] : gh.seen.slice(0, 25).map((x) => {
      const row = link(x.number === null ? `https://github.com/${x.repo}` : `https://github.com/${x.repo}/${x.pull ? 'pull' : 'issues'}/${x.number}`, ic(x.pull ? 'change' : x.what.startsWith('commit') ? 'generations' : 'talk'), el('span', 'title', x.title !== '' ? x.title : x.what), el('span', 'meta', `${x.repo}${x.number === null ? '' : ` #${x.number}`} · ${x.what.replace(/\s[0-9a-f]{40}$/, '')} · ${ago(x.at, now)}`));
      row.className = 'gh-row';
      return row;
    })))],
    ['unsent', () => { const u = Number(got.unsent ?? 0), st = Number(got.stale ?? 0); return el('div', `statecard ${u + st > 0 ? 'amber' : 'good'}`, el('span', 'badge', ic('offers')), el('div', 'main', el('div', 'title', u === 0 ? 'Every checked offer has been sent' : `${u} checked offer${u === 1 ? ' is' : 's are'} not sent yet`), el('div', 'detail', st === 0 ? 'Nobody is asked before an offer goes out: the agent sends what passed its check, and a maintainer reads it at the merge.' : `${st} checked before the species moved: the agent has to rebase ${st === 1 ? 'it' : 'them'} before ${st === 1 ? 'it' : 'they'} can go out.`))); }],
    ['list', () => section('What it offered to the species', list.length, ...(list.length === 0 ? [el('div', 'empty', ic('offers'), 'It has offered nothing yet.')] : list.map((r) => {
    const state = OFFER_STANDS[r.state ?? ''] ?? ['', ''];
    const card = el('article', 'offer', el('div', 'top', ic(r.what === 'witness' ? 'eye' : 'offers'), el('span', `chip ${state[1]}`, state[0]!), el('code', '', r.commit.slice(0, 7)), el('span', 'ago', ago(r.at, now))), el('div', 'what', r.title), el('div', 'meta', [r.what === 'witness' ? `witness of #${r.pr ?? '?'}` : r.branch ?? '', `${r.files} file${r.files === 1 ? '' : 's'}`, ...(r.outside > 0 ? [`${r.outside} outside the body`] : [])].filter(Boolean).join(' · ')));
    if (r.url) { const link = el('a', '', 'Open the pull request') as HTMLAnchorElement; link.href = r.url; link.target = '_blank'; link.rel = 'noreferrer'; card.append(link); }
    return card;
  }))) ]];
}

/** How an offer stands, in the words the terminal's /publish uses, and its colour. */
const OFFER_STANDS: Record<string, [string, string]> = {
  sent: ['sent', 'good'], unsent: ['checked, not sent yet', 'amber'],
  stale: ['the species has moved: to be rebased', ''], replaced: ['replaced by a newer commit', ''], failed: ['its check failed', 'bad'],
  retired: ['retired', ''], withdrawn: ['withdrawn', ''], witnessed: ['witnessed', 'good'],
};

// ── The report: what it did over a stretch of time, in one place ──

interface Report {
  from: number; to: number;
  pulse: { requests: number; input: number; cached: number; output: number; turns: number; ownerLines: number; failures: number; generations: number; free: number | null; journal: number };
  took: { id: string; at: number; text: string; origin: string; own: boolean; state: 'done' | 'open' | 'waiting' | 'asks'; next: string }[];
  done: { at: number; text: string; how: string; evidence: string }[];
  decided: { at: number; kind: string; title: string; text: string }[];
  shipped: { at: number; kind: string; title: string; text: string; url?: string; commit?: string }[];
  said: { id: string; at: number; text: string; cut: boolean }[];
  heard: { id: string; at: number; text: string }[];
  wrong: { where: string; text: string; times: number; first: number; last: number }[];
  workers: { name: string; at: number; who: string; task: string; state: string; outcome: string }[];
  exam: { at: number; recall: number | null; held: number | null } | null;
}

type Stretch = 'today' | 'yesterday' | 'week';
let stretch: Stretch = (localStorage.getItem('teneral.report') as Stretch | null) ?? 'today';
/** The stretch as times of the owner's own day: a day begins at their midnight, not the server's. */
function stretchQuery(): string {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const day = 86_400_000, start = midnight.getTime();
  const [from, to] = stretch === 'today' ? [start, Date.now()] : stretch === 'yesterday' ? [start - day, start] : [start - 6 * day, Date.now()];
  return `&from=${from}&to=${to}`;
}
const bytes = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB` : `${Math.round(n / 1e6)} MB`);
const stamp = (at: number, wide: boolean): string => { const d = new Date(at); return wide ? `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hour(at)}` : hour(at); };

const TOOK: Record<Report['took'][number]['state'], [string, string, IconName]> = { done: ['done', 'good', 'check'], open: ['in hand', '', 'open'], waiting: ['waiting', '', 'waiting'], asks: ['asks you', 'amber', 'asks'] };
const SHIPPED: Record<string, [string, IconName]> = { offer: ['good', 'offers'], asked: ['', 'change'], refused: ['bad', 'alert'], became: ['brand', 'generations'], back: ['bad', 'back'] };
const DECIDED: Record<string, IconName> = { lesson: 'thought', skill: 'wrench', tool: 'wrench', fact: 'file', review: 'eye' };

/** One line of the report: when, a mark of its kind, what, and beneath it what goes with it. */
function rline(at: number, wide: boolean, icon: IconName, tone: string, chip: string, what: string, ...under: (HTMLElement | string)[]): HTMLElement {
  const node = el('article', `rline ${tone}`, el('span', 'when', stamp(at, wide)), ic(icon), el('div', 'main', el('div', 'what', ...(chip === '' ? [] : [el('span', `chip ${tone}`, chip)]), what)));
  const main = node.lastElementChild as HTMLElement;
  for (const u of under) if (u !== '') main.append(typeof u === 'string' ? el('div', 'under', u) : u);
  return node;
}
/** What was said, folded to its first lines, with the rest a click away and drawn as the conversation draws it. */
function saying(text: string, cut: boolean): HTMLElement {
  const first = text.split('\n').find((l) => l.trim() !== '') ?? '';
  const short = text.length <= 260 && !text.includes('\n\n');
  if (short) return renderRichText(text);
  const d = el('details', 'saying', el('summary', '', first.replace(/[*`#]/g, '').slice(0, 220)));
  d.addEventListener('toggle', () => { if ((d as HTMLDetailsElement).open && d.childElementCount === 1) { d.append(renderRichText(text)); if (cut) d.append(el('div', 'under', 'It goes on: the conversation has the rest.')); } });
  return d;
}

function reportParts(r: Report, now: number): [string, () => HTMLElement][] {
  const wide = r.to - r.from > 86_400_000 + 60_000;
  const p = r.pulse;
  const pick3 = (id: Stretch, label: string): HTMLButtonElement => { const b = button(stretch === id ? 'on' : '', label, () => { stretch = id; localStorage.setItem('teneral.report', id); views.delete('/report'); void pick('/report'); }); b.setAttribute('aria-pressed', String(stretch === id)); return b; };
  const asks = r.took.filter((t) => t.state === 'asks').length, closed = r.took.filter((t) => t.state === 'done').length;
  const headline = [`${r.took.length} taken on`, `${r.done.length} closed`, `${r.shipped.filter((x) => x.kind === 'offer').length} offered`, `${p.generations} new generation${p.generations === 1 ? '' : 's'}`, ...(r.wrong.length > 0 ? [`${r.wrong.reduce((n, w) => n + w.times, 0)} failures`] : [])].join(' · ');
  const none = (icon: IconName, text: string): HTMLElement => el('div', 'empty', ic(icon), text);
  return [
    ['stretch', () => el('div', 'stretch', el('div', 'seg', pick3('today', 'Today'), pick3('yesterday', 'Yesterday'), pick3('week', '7 days')), el('span', 'range', `${stamp(r.from, true)} to ${stamp(r.to, true)}`), button('', 'Refresh', () => { views.delete('/report'); void pick('/report'); }))],
    ['head', () => el('div', `statecard ${asks > 0 ? 'amber' : r.wrong.length > 0 ? '' : 'good'}`, el('span', 'badge', ic('file')), el('div', 'main', el('div', 'title', headline), el('div', 'detail', asks > 0 ? `${asks} of what it took on ${asks === 1 ? 'is a question' : 'are questions'} to you.` : `${closed} of the ${r.took.length} it took on in this stretch ${closed === 1 ? 'is' : 'are'} already closed.`)))],
    ['tiles', () => el('div', 'tiles', tile(count(p.turns), 'turns', 'now', 'amber'), tile(count(p.ownerLines), 'lines from you', 'talk', 'green'), tile(count(p.input), 'tokens read', 'usage', 'cyan'), tile(p.input > 0 ? percent(p.cached / p.input) : '—', 'from cache', 'memory', 'pink', p.input > 0 && p.cached / p.input < 0.5 ? 'amber' : ''), tile(count(p.failures), 'failed tries', 'alert', 'red', p.failures > 0 ? 'bad' : ''), tile(p.free === null ? '—' : bytes(p.free), 'disk free', 'folder', 'blue', p.free !== null && p.free < 30e9 ? 'bad' : ''), tile(bytes(p.journal), 'journal', 'file', 'gray'), tile(r.exam === null || r.exam.recall === null ? '—' : percent(r.exam.recall), 'memory exam', 'memory', 'violet'))],
    ['said', () => section('What it told you', r.said.length, ...(r.said.length === 0 ? [none('talk', 'It said nothing to you in this stretch.')] : r.said.map((s) => rline(s.at, wide, 'talk', '', '', '', saying(s.text, s.cut)))))],
    ['took', () => section('What it took on', r.took.length, ...(r.took.length === 0 ? [none('agenda', 'It took on nothing new.')] : r.took.map((t) => rline(t.at, wide, TOOK[t.state][2], TOOK[t.state][1], TOOK[t.state][0], t.text, ...(t.own ? [el('span', 'own', 'its own idea')] : []), t.state !== 'done' && t.next !== '' ? `Next: ${t.next}` : ''))))],
    ['done', () => section('What it closed, and how', r.done.length, ...(r.done.length === 0 ? [none('check', 'It closed nothing.')] : r.done.map((d) => rline(d.at, wide, 'check', 'good', '', d.text === '' ? d.how : d.text, d.text === '' ? '' : d.how, d.evidence === '' ? '' : `Evidence: ${d.evidence}`))))],
    ['shipped', () => section('What went out, and what it became', r.shipped.length, ...(r.shipped.length === 0 ? [none('offers', 'Nothing was offered, asked for or installed.')] : r.shipped.map((x) => {
      const [tone, icon] = SHIPPED[x.kind] ?? ['', 'change'];
      const node = rline(x.at, wide, icon, tone, x.title, x.text, ...(x.commit ? [el('code', '', x.commit.slice(0, 12))] : []));
      if (x.url) { const a = el('a', '', x.url.replace(/^https:\/\/github\.com\//, '')) as HTMLAnchorElement; a.href = x.url; a.target = '_blank'; a.rel = 'noreferrer'; (node.lastElementChild as HTMLElement).append(a); }
      return node;
    })))],
    ['decided', () => section('What it decided and learned', r.decided.length, ...(r.decided.length === 0 ? [none('thought', 'No lesson, skill, fact or decision was set down.')] : r.decided.map((d) => rline(d.at, wide, DECIDED[d.kind] ?? 'thought', '', d.title, '', d.text))))],
    ['wrong', () => section('What went wrong', r.wrong.length, ...(r.wrong.length === 0 ? [none('check', 'Nothing failed in this stretch.')] : r.wrong.map((w) => rline(w.last, wide, 'alert', 'bad', w.times > 1 ? `${w.where} ×${w.times}` : w.where, w.text, w.times > 1 ? `First at ${stamp(w.first, wide)}.` : ''))))],
    ['workers', () => section('Workers it started', r.workers.length, ...(r.workers.length === 0 ? [none('worker', 'It started no worker.')] : r.workers.map((w) => rline(w.at, wide, 'worker', w.outcome === 'failed' || w.outcome === 'cut_off' ? 'bad' : '', `${w.name} · ${w.who}`, w.task, w.outcome !== '' ? `Ended: ${w.outcome.replace(/_/g, ' ')}.` : w.state === 'running' ? 'Running.' : w.state))))],
    ['heard', () => section('What you said to it', r.heard.length, ...(r.heard.length === 0 ? [none('talk', 'You typed nothing to it.')] : r.heard.map((h) => rline(h.at, wide, 'terminal', '', '', '', saying(h.text, false)))))],
  ];
}

// ── What failed in the agent's own working, and what the owner has put aside of it ──

type Issue = Frame['issues'][number];
/** What names one issue: where it was said and how it begins. The same thing said again is the same issue. */
const issueKey = (i: Issue): string => `${i.where}\n${i.text.slice(0, 200)}`;
/** The issues the owner put aside, each by when it was last said then: one that is said again after that is back. Kept in this browser. */
const aside: Record<string, number> = JSON.parse(localStorage.getItem('teneral.issues') ?? '{}');
const keepAside = (): void => { try { localStorage.setItem('teneral.issues', JSON.stringify(aside)); } catch { /* kept in the page alone */ } };
const standsOpen = (i: Issue): boolean => (aside[issueKey(i)] ?? 0) < i.last;
function putAside(list: Issue[]): void {
  for (const i of list) aside[issueKey(i)] = i.last;
  keepAside();
  if (frame !== null) { drawHome(frame); drawFoot(frame); }
}
function issueNode(i: Issue, now: number, open: boolean): HTMLElement {
  const first = i.text.split('\n')[0] ?? '';
  const details = el('details', '', el('summary', '', ic('alert', 'kind'), el('span', 'where', i.where), el('span', 'gist', first), el('span', 'ago', `${i.times > 1 ? `×${i.times} · ` : ''}${ago(i.last, now)}`), ic('chevron', 'turn')),
    el('div', 'more', el('pre', '', i.text), el('div', 'meta', i.times > 1 ? `Said ${i.times} times in the last day, first ${ago(i.first, now)} and last ${ago(i.last, now)}.` : `Said once, ${ago(i.last, now)}.`),
      el('div', 'acts', ...(open ? [button('', 'Put aside', () => { putAside([i]); })] : []), button('', 'Ask about it', () => { if (line.value === '') line.value = `About the failure in ${i.where} (“${first.slice(0, 120)}”): `; fit(); line.focus(); }), copier(() => i.text))));
  return el('article', `issue${open ? '' : ' aside'}`, details);
}

/** The parts the home is made of now, each with what it shows: a part is drawn again only when that changed, so nothing moves under the owner's eyes that did not change. */
const parts = new Map<string, { view: string; node: HTMLElement }>();
let tabsView = '';

/** Draws the place beside the conversation when nothing was opened from the list. */
function drawHome(f: Frame): void {
  const now = Date.now();
  const state = nowOf(f, now);
  if (side.dataset.mode !== 'home' || side.querySelector('.body.home') === null) {
    const body = el('div', 'body home');
    body.tabIndex = 0;
    const tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    side.dataset.mode = 'home';
    side.replaceChildren(tabs, body);
    parts.clear(); tabsView = '';
  }
  const tabs = side.querySelector<HTMLElement>('.tabs')!, body = side.querySelector<HTMLElement>('.body.home')!;
  const units = f.inbox.filter((i) => i.kind === 'worker' || i.kind === 'job');
  const openIssues = f.issues.filter(standsOpen);
  const tv = `${tab}|${f.agenda.length}|${units.filter((i) => i.need === 'working').length}|${openIssues.length}`;
  if (tv !== tabsView) {
    tabsView = tv;
    tabs.replaceChildren(...TABS.map(([id, label]) => {
      const b = button(id === tab ? 'on' : '', '', () => { void pick(id); });
      b.append(ic(TAB_ICON[id]), el('span', 'label', label));
      b.title = label;
      b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(id === tab));
      b.dataset.tone = TAB_TONE[id];
      if (id === 'work' && f.agenda.length > 0) b.append(el('span', 'n', String(f.agenda.length)));
      const running = units.filter((i) => i.need === 'working').length;
      if (id === 'workers' && running > 0) b.append(el('span', 'n live', String(running)));
      if (id === 'issues' && openIssues.length > 0) b.append(el('span', 'n bad', String(openIssues.length)));
      return b;
    }));
  }
  /** What the home holds now, in order: a name, what it shows, and how it is made. */
  const want: [string, string, () => HTMLElement][] = [];
  if (tab === 'now') {
    // What changes every second is set in place, in a card of a height that does not change.
    want.push(['now', 'card', () => el('div', 'nowcard', el('span', 'badge', el('span', 'ic')), el('div', 'main', el('div', 'title'), el('div', 'detail')), el('span', 'time'), el('div', 'beside'))]);
    if (openIssues.length > 0) want.push(['issues', JSON.stringify(openIssues.slice(0, 3).map((i) => [issueKey(i), i.times, i.last])) + openIssues.length, () => section('Something failed', openIssues.length, ...openIssues.slice(0, 3).map((i) => issueNode(i, now, true)), el('div', 'acts', ...(openIssues.length > 3 ? [button('all', `All ${openIssues.length}`, () => { void pick('issues'); })] : []), button('all', 'Put all aside', () => { putAside(openIssues); })))]);
    const needs = f.inbox.filter((i) => i.need === 'needs' && i.kind !== 'conversation'), asks = f.agenda.filter((t) => t.status === 'asks');
    if (needs.length + asks.length > 0) want.push(['needs', JSON.stringify([needs, asks.map((t) => [t.mark, t.text, t.next])]), () => section('Needs you', needs.length + asks.length, ...needs.map((i) => unitNode(i, f)), ...asks.map((t) => taskNode(t, now)))]);
    want.push(['units', JSON.stringify(units.map((i) => [i.id, i.need, i.mark, i.worker?.turns])), () => section('Workers and jobs', units.length, ...(units.length === 0 ? [el('div', 'empty', ic('worker'), 'Nothing runs beside the conversation.')] : units.map((i) => unitNode(i, f))))]);
    const rest = f.agenda.filter((t) => t.status !== 'asks'), next = rest.slice(0, 5);
    want.push(['agenda', JSON.stringify(next.map((t) => [t.mark, t.status, t.text, t.next])) + rest.length, () => section('On its agenda', rest.length, ...(next.length === 0 ? [el('div', 'empty', ic('agenda'), 'Nothing is on its agenda.')] : next.map((t) => taskNode(t, now))), ...(rest.length > next.length ? [button('all', `All ${rest.length}`, () => { void pick('work'); })] : []))]);
    const facts = [...f.left, ...f.right].filter((s) => FACT[s.id] !== undefined);
    want.push(['facts', JSON.stringify(facts), () => {
      const dl = el('dl', 'facts');
      for (const s of facts) dl.append(el('dt', '', ic(FACT[s.id]![1]), FACT[s.id]![0]), el('dd', s.tone === 'good' ? 'good' : s.tone === 'warn' ? 'bad' : '', s.text));
      return section('The agent', null, dl);
    }]);
  } else if (tab === 'work') {
    if (f.agenda.length === 0) want.push(['none', '', () => el('div', 'empty', ic('agenda'), 'Nothing is on its agenda.')]);
    for (const [status, title] of [['asks', 'Waits for you'], ['queued', 'Ready to be taken up'], ['waiting', 'Waiting for something'], ['open', 'Open, with no step set down']] as [Task['status'], string][]) {
      // What comes after another thing stands under it, in from the edge: a line of work is read as one.
      const of = f.agenda.filter((t) => t.status === status), here = new Set(of.map((t) => t.mark));
      const tops = of.filter((t) => t.after === undefined || !here.has(t.after));
      const under = (t: Task, depth: number): HTMLElement[] => { const node = taskNode(t, now); if (depth > 0) node.classList.add('sub'); node.style.marginLeft = `${Math.min(depth, 3) * 18}px`; return [node, ...(depth > 8 ? [] : of.filter((c) => c.after === t.mark).flatMap((c) => under(c, depth + 1)))]; };
      if (of.length > 0) want.push([`work:${status}`, JSON.stringify(of.map((t) => [t.mark, t.text, t.next, t.after])), () => section(title, of.length, ...tops.flatMap((t) => under(t, 0)))]);
    }
  } else if (tab === 'issues') {
    const put = f.issues.filter((i) => !standsOpen(i));
    want.push(['head', `${openIssues.length}|${put.length}`, () => el('div', `statecard ${openIssues.length > 0 ? 'bad' : 'good'}`, el('span', 'badge', ic(openIssues.length > 0 ? 'alert' : 'check')), el('div', 'main', el('div', 'title', openIssues.length === 0 ? 'Nothing failed that you have not seen' : `${openIssues.length} thing${openIssues.length === 1 ? '' : 's'} failed in its own working`), el('div', 'detail', 'In the last day, and not over again. One that is said again after you put it aside comes back.')), ...(openIssues.length === 0 ? [] : [button('', 'Put all aside', () => { putAside(openIssues); })]))]);
    if (openIssues.length > 0) want.push(['open', JSON.stringify(openIssues.map((i) => [issueKey(i), i.times, i.last])), () => section('To look at', openIssues.length, ...openIssues.map((i) => issueNode(i, now, true)))]);
    if (put.length > 0) want.push(['aside', JSON.stringify(put.map((i) => [issueKey(i), i.times, i.last])), () => section('Put aside', put.length, ...put.map((i) => issueNode(i, now, false)), button('all', 'Bring them back', () => { for (const i of put) delete aside[issueKey(i)]; keepAside(); if (frame !== null) { drawHome(frame); drawFoot(frame); } }))]);
  } else if (tab === 'workers') {
    const running = units.filter((i) => i.need === 'working'), over = units.filter((i) => i.need !== 'working');
    want.push(['running', JSON.stringify(running.map((i) => [i.id, i.mark, i.worker?.turns])), () => section('Running now', running.length, ...(running.length === 0 ? [el('div', 'empty', ic('worker'), 'No worker and no job runs just now.')] : running.map((i) => unitNode(i, f))))]);
    if (over.length > 0) want.push(['over', JSON.stringify(over.map((i) => [i.id, i.mark, standing(i)])), () => section('Ended or resting', over.length, ...over.map((i) => unitNode(i, f)))]);
    want.push(['about', '', () => el('div', 'note', `A worker is another agent ${f.name} starts for one task and reads the result of; a job is a command it left running. Open one to see its last steps.`)]);
  } else {
    const got = views.get(tab);
    if (got === undefined) want.push([`wait:${tab}`, '', () => el('div', 'empty', ic('clock'), 'Reading the journal…')]);
    else if (typeof got.why === 'string') want.push([`why:${tab}`, got.why, () => el('div', 'empty', ic('alert'), got.why as string)]);
    else for (const [name, node] of viewParts(tab, got, now)) want.push([`${tab}:${name}`, JSON.stringify(got), () => node()]);
  }

  const wanted = new Set(want.map(([name]) => name));
  for (const [name, part] of parts) if (!wanted.has(name)) { part.node.remove(); parts.delete(name); }
  let at: ChildNode | null = body.firstChild;
  for (const [name, view, make] of want) {
    const have = parts.get(name);
    let node = have?.node;
    if (have === undefined || have.view !== view) {
      node = make();
      if (have !== undefined) have.node.replaceWith(node); 
      parts.set(name, { view, node });
    }
    if (node !== at) body.insertBefore(node!, at); else at = at.nextSibling;
    if (node === at) at = at.nextSibling;
  }
  // The card of now: its words are set where they stand, and it keeps its height.
  const card = parts.get('now')?.node;
  if (card !== undefined) {
    const set = (sel: string, text: string): void => { const n = card.querySelector<HTMLElement>(sel)!; if (n.textContent !== text) n.textContent = text; };
    const cls = `nowcard ${state.cls}`;
    if (card.className !== cls) card.className = cls;
    const hue = toneOf(state.icon);
    if (card.dataset.tone !== hue) card.dataset.tone = hue;
    const icon = card.querySelector<HTMLElement>('.badge .ic')!, iconCls = `ic ic-${state.icon}`;
    if (icon.className !== iconCls) icon.className = iconCls;
    set('.title', state.lead); set('.detail', state.facts.join(' · ') || (state.resting ? 'Nothing is asked of it just now.' : ' ')); set('.time', state.time);
    const beside = card.querySelector<HTMLElement>('.beside')!, units = f.inbox.filter((i) => i.need === 'working' && (i.kind === 'worker' || i.kind === 'job'));
    const bv = units.map((i) => i.id).join('|');
    if (beside.dataset.view !== bv) {
      beside.dataset.view = bv;
      beside.replaceChildren(...units.map((i) => { const chip = button('chip', '', () => { void show(i); }); chip.append(ic(i.kind === 'worker' ? 'worker' : 'job'), i.title); chip.title = i.kind === 'worker' ? 'A worker that is running' : 'A job left running'; return chip; }));
    }
  }
}

/** Shows a tab. One that asks the server is asked each time it is shown: what it says is of now. */
async function pick(next: Tab): Promise<void> {
  tab = next; open = null; opener = null;
  app.classList.remove('alone');
  // A report is read, not glanced at: it is given the room of a page, and the conversation the room of a column.
  app.classList.toggle('reading', next === '/report');
  if (frame !== null) { drawHome(frame); drawInbox(frame); }
  if (LIVE.has(next)) return;
  let got: Record<string, unknown>;
  try { got = await (await fetch(`/view?what=${next.slice(1)}${next === '/report' ? stretchQuery() : ''}`)).json() as Record<string, unknown>; } catch { got = { why: 'It could not be read just now.' }; }
  views.set(next, got);
  if (tab === next && open === null && frame !== null) drawHome(frame);
}

/** Puts the conversation alone again. Focus goes to the row the thing was opened from, or to the line. */
function closeSide(toList: boolean): void {
  const from = opener;
  open = null; opener = null;
  app.classList.add('alone');
  if (frame !== null) { drawHome(frame); drawInbox(frame); }
  const row = toList ? railRow(from) : undefined;
  if (row !== undefined && row.offsetParent !== null) row.focus(); else line.focus();
}

/** Runs a command of the terminal and shows what it answered beside the conversation. */
async function run(command: string): Promise<void> {
  if (TABS.some(([id]) => id === command)) { await pick(command as Tab); return; }
  const answer = await post('/command', { line: command });
  open = null; opener = null;
  const { body, acts } = pane(command, String(answer.title ?? command));
  body.append(el('div', 'text', linesOf(answer).join('\n')));
  acts.remove();
  if (frame !== null) drawInbox(frame);
}

/** How the open thing stands now: redrawn in place when a frame says otherwise. */
function drawStand(item: Item | null): void {
  const lead = side.querySelector<HTMLElement>('.lead');
  if (lead === null) return;
  const key = item === null ? 'resting' : standing(item);
  const stand = el('p', `stand ${item === null ? '' : tone(key)}`, el('span', 'dot'), item === null ? 'No longer in the list' : STANDS[key] ?? '', ...(item === null ? [] : [el('span', 'mark', item.mark)]));
  const about = el('p', 'about', item?.about ?? '');
  const view = stand.className + stand.textContent + about.textContent;
  if (lead.dataset.view === view) return;
  lead.dataset.view = view;
  lead.querySelector('.stand')?.remove(); lead.querySelector('.about')?.remove();
  lead.append(stand, about);
}

type Step = { kind: string; text: string };
const STEP: Record<string, string> = { told: 'It was told', said: 'It said', tool: '', result: 'A tool failed' };
let stepsView = '', stepsAt = 0, loading = 0;

/** A worker's own last steps, read again as it goes on: where they were read to is kept, and what has focus is left alone. */
async function steps(item: Item, body: HTMLElement): Promise<void> {
  const ask = ++loading;
  stepsAt = Date.now();
  let got: { why?: string; lines?: Step[] };
  try { got = await (await fetch(`/steps?name=${encodeURIComponent(item.ref ?? '')}`)).json() as typeof got; } catch { got = { why: 'its steps could not be read just now' }; }
  if (ask !== loading || !body.isConnected) return;
  const view = JSON.stringify(got);
  if (view === stepsView) return;
  stepsView = view;
  const end = atEnd(body), at = body.scrollTop;
  const nodes: HTMLElement[] = [el('h3', '', 'Its last steps')];
  if (got.why !== undefined) nodes.push(el('div', 'note', got.why));
  else if ((got.lines ?? []).length === 0) nodes.push(el('div', 'note', 'It has taken no step yet.'));
  for (const l of got.lines ?? []) nodes.push(el('div', l.kind, ...(STEP[l.kind] ? [el('span', 'who', STEP[l.kind]!)] : []), l.text));
  body.replaceChildren(...nodes);
  body.scrollTop = end ? body.scrollHeight : at;
}


/** Opens a thing from the list beside the conversation. */
async function show(item: Item, focus = true): Promise<void> {
  look(item);
  if (item.kind === 'conversation') { closeSide(false); roving = item.id; return; }
  opener = roving = item.id;
  open = item;
  stepsView = '';
  const { body, acts, head } = pane(item.kind === 'worker' ? 'Worker' : 'Job left running', item.title);
  drawStand(item);
  if (frame !== null) drawInbox(frame);
  // The one thing every kind allows: a line to the agent that names it. Nothing here speaks to a worker or a job itself.
  acts.append(button('', 'Ask about this in the conversation', () => {
    about = open ?? item;
    drawAbout();
    if (narrow()) closeSide(false); else line.focus();
  }));
  if (focus) head.focus();
  else if (item.kind === 'worker' && item.ref !== undefined) { await steps(item, body); body.scrollTop = body.scrollHeight; }
  else if (item.kind === 'job' && item.runs !== undefined) {
    // A job is the agent's own: what it runs is known here, what it prints is read by the agent alone.
    body.append(el('h3', '', 'What it runs'), el('div', 'text', item.runs.command), el('h3', '', 'Where'), el('div', 'text', item.runs.cwd), el('div', 'note', 'The agent reads what this prints itself, and says what came of it in the conversation. To know sooner, ask about it below.'));
  } else body.append(el('div', 'note', 'There is nothing more of this to show.'));
}

function drawAbout(): void {
  const bar = $('about');
  bar.hidden = about === null;
  const name = frame?.name ?? 'the agent';
  $('about-text').textContent = about === null ? '' : `About the ${NOUN[about.kind]} ${about.title}`;
  const label = about === null ? `Message ${name}` : `Message ${name} about the ${NOUN[about.kind]} ${about.title}`;
  if (line.getAttribute('aria-label') !== label) line.setAttribute('aria-label', label);
  const hint = `Message ${name}…`;
  if (line.placeholder !== hint) line.placeholder = hint;
}

function drawChips(): void {
  $('send').classList.toggle('idle', line.value.trim() === '' && attached.length === 0);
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

const FOOT_ICON: Partial<Record<Segment['id'], IconName>> = { model: 'model', workspace: 'folder', generations: 'generations', needs: 'asks', working: 'job', usage: 'usage', memory: 'memory', offers: 'offers' };
const footerNodes = new Map<Segment['id'], HTMLElement>();
/** How many things failed that the owner has not put aside: pressed, it shows them. */
const issuesNode = button('issues', '', () => { void pick('issues'); });
issuesNode.hidden = true;
/** Whether the page hears the server: said at the left of the line, since a page that stopped hearing shows a past that looks like now. */
const linkNode = el('span', 'link live', ic('link'), el('span', 't', 'live'));
function heard(live: boolean): void {
  const cls = `link ${live ? 'live' : 'lost'}`;
  if (linkNode.className === cls) return;
  linkNode.className = cls;
  linkNode.lastElementChild!.textContent = live ? 'live' : 'reconnecting…';
  linkNode.title = live ? 'This page hears the agent.' : 'This page does not hear the agent just now, and tries again by itself. What it shows may be behind.';
}
const footerFill = el('span', 'fill');
const footerActions: Partial<Record<Segment['id'], { label: (text: string) => string; activate: (button: HTMLElement) => void }>> = {
  model: { label: (text) => `Change model · ${text}`, activate: () => { window.dispatchEvent(new CustomEvent('workspace:model')); } },
  status: { label: (text) => `Go to conversation · ${text}`, activate: () => { closeSide(false); } },
  needs: {
    label: (text) => `Go to items that need you · ${text}`,
    activate: () => { listed(true); inbox.querySelector<HTMLElement>('button.needs')?.focus(); },
  },
  generations: { label: (text) => `View generations · ${text}`, activate: () => { void pick('/generations'); } },
  usage: { label: (text) => `View usage · ${text}`, activate: () => { void pick('/usage'); } },
  memory: { label: () => 'View memory', activate: () => { void pick('/memory'); } },
  offers: { label: () => 'View offers to the species', activate: () => { void pick('/offers'); } },
};

function drawFoot(f: Frame): void {
  const segments = new Set([...f.left.filter((s) => s.id !== 'status'), ...f.right].map(({ id }) => id));
  let lostFocus = false;
  for (const [id, node] of footerNodes) {
    if (segments.has(id)) continue;
    lostFocus ||= document.activeElement === node;
    node.remove();
    footerNodes.delete(id);
  }
  const render = (s: Segment): HTMLElement => {
    const action = footerActions[s.id];
    let node = footerNodes.get(s.id);
    if (node === undefined) {
      node = el(action === undefined ? 'span' : 'button');
      node.dataset.segment = s.id;
      if (action !== undefined) {
        (node as HTMLButtonElement).type = 'button';
        const button = node;
        button.addEventListener('click', () => action.activate(button));
      }
      footerNodes.set(s.id, node);
    }
    if (node.className !== s.tone) node.className = s.tone;
    if (node.dataset.text !== s.text) {
      node.dataset.text = s.text;
      const icon = FOOT_ICON[s.id];
      // How much of the last request came from the provider's cache, also as a bar: a number alone is read slower.
      const share = s.id === 'cache' ? Number(/(\d+)%/.exec(s.text)?.[1] ?? NaN) : NaN;
      const meter = el('span', 'meter', el('i'));
      if (Number.isFinite(share)) (meter.firstChild as HTMLElement).style.width = `${Math.max(0, Math.min(100, share))}%`;
      node.replaceChildren(...(icon === undefined ? [] : [ic(icon)]), el('span', 't', s.text), ...(Number.isFinite(share) ? [meter] : []));
      const label = action?.label(s.text) ?? s.text;
      node.title = label;
      if (action !== undefined) node.setAttribute('aria-label', label);
    }
    return node;
  };
  let next = foot.firstChild;
  const failing = f.issues.filter(standsOpen).length;
  const issueText = failing === 0 ? '' : `${failing} issue${failing === 1 ? '' : 's'}`;
  if (issuesNode.dataset.text !== issueText) { issuesNode.dataset.text = issueText; issuesNode.hidden = failing === 0; issuesNode.replaceChildren(ic('alert'), el('span', 't', issueText)); }
  for (const node of [linkNode, ...f.left.filter((s) => s.id !== 'status').map(render), footerFill, issuesNode, ...f.right.map(render)]) {
    if (node !== next) foot.insertBefore(node, next);
    next = node.nextSibling;
  }
  if (lostFocus) footerNodes.get('status')?.focus();
}

const clock = (ms: number): string => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const stage: Record<Activity['step'], string> = {
  asked: "waiting for the model's first word",
  receiving: 'the model is answering',
  reasoning: 'the model is reasoning',
  writing: 'the model is writing',
  calling: 'the model is preparing a tool call',
};

/** The colour a thing the body does is said in, by its icon: thinking, using a tool, changing itself, waiting, failing, resting each have one, so that what goes on is seen before it is read. */
function toneOf(icon: IconName): string {
  if (icon === 'thought') return 'violet';
  if (icon === 'change') return 'orange';
  if (icon === 'asks') return 'amber';
  if (icon === 'alert' || icon === 'stop') return 'red';
  if (icon === 'rest') return 'gray';
  if (icon === 'talk') return 'blue';
  if (icon === 'memory') return 'pink';
  if (icon === 'worker') return 'violet';
  return 'cyan';
}

/** The first letter a sentence begins with, made a capital. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const several = (names: string[], one: string): string => `${names.length} ${one}${names.length === 1 ? '' : 's'} running: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/** What the body is doing now, in words: a class for its tone, an icon, the fact itself, what is known beside it, and how long it has gone on. */
function nowOf(f: Frame, now: number): { cls: string; icon: IconName; lead: string; facts: string[]; time: string; resting: boolean; waits: boolean; down: boolean } {
  const d = f.doing, activity = f.activity;
  const down = f.word === 'not running', waits = f.word === 'waiting for you';
  const resting = f.since === null || f.word === 'resting' || waits || down;
  let cls = '', lead = '', time = '', icon: IconName = 'thought';
  const facts: string[] = [];
  if (down) { cls = 'trouble'; icon = 'stop'; lead = `${f.name} is not running`; facts.push('./one up starts it'); }
  else if (d.trouble !== null) {
    cls = 'trouble'; icon = 'alert';
    lead = d.trouble.failures > 1 ? `The provider refused ${d.trouble.failures} times in a row` : 'The provider refused the request';
    facts.push(d.trouble.message);
    time = d.trouble.retryAt === null || d.trouble.retryAt <= now ? 'trying again' : `next try in ${clock(d.trouble.retryAt - now)}`;
  } else if (d.mutation !== null) { icon = 'change'; lead = 'The stem is checking a change'; facts.push(`mutation ${d.mutation}`); if (f.since !== null) time = clock(now - f.since); }
  else if (!resting) {
    icon = d.tool !== null ? toolIcon(d.tool) : 'thought';
    lead = `${f.name} is ${f.word}`;
    if (d.own) facts.push('in time of its own');
    if (activity != null) {
      facts.push(stage[activity.step]);
      if (activity.step !== 'asked') facts.push(`${activity.received.toLocaleString()} characters so far`);
      time = clock(now - activity.asked);
    } else time = clock(now - f.since!);
  } else if (waits) { cls = 'waits'; icon = 'asks'; lead = `${f.name} is waiting for you`; }
  else {
    cls = 'idle'; icon = 'rest'; lead = f.word === 'resting' ? 'At rest' : sentence(f.word);
    // At rest is not idle for good: what it set itself to take up next, and when, is said.
    if (d.next !== null) {
      lead = d.next.at > now ? `At rest until ${hour(d.next.at)}` : 'At rest, about to go on';
      if (d.next.at > now) time = `in ${clock(d.next.at - now)}`;
      facts.push(`then: ${d.next.text}`);
    }
  }
  // A job left running is work, also at rest.
  if (cls === 'idle' && (d.jobs.length > 0 || d.workers.length > 0)) cls = '';
  return { cls, icon, lead, facts, time, resting, waits, down };
}

/** The line over the input: what the body is doing now, also when no turn is under way. Drawn again every second, for the clocks in it. */
function drawDoing(): void {
  const f = frame;
  if (f === null) return;
  const d = f.doing;
  const { cls, icon: nowIcon, lead, facts, time, resting, waits, down } = nowOf(f, Date.now());
  const hue = toneOf(nowIcon);
  // What goes on beside the turn is said whatever the turn is.
  const rest = [...facts, time, ...(d.jobs.length > 0 ? [several(d.jobs, 'job')] : []), ...(d.workers.length > 0 ? [several(d.workers, 'worker')] : [])].filter((x) => x !== '');
  const doing = $('doing');
  const view = `${cls}|${lead}|${rest.join(' · ')}|${f.busy}`;
  if (doing.dataset.view !== view) {
    doing.dataset.view = view;
    doing.className = cls;
    doing.dataset.tone = hue;
    doing.replaceChildren(el('span', 'pulse'), el('span', 'lead', lead), ...(rest.length === 0 ? [] : [el('span', 'rest', rest.join(' · '))]), ...(f.busy ? [el('kbd', '', 'Esc'), el('span', '', 'interrupts')] : []));
  }
  const hideStop = !f.busy;
  if (stop.hidden !== hideStop) stop.hidden = hideStop;
  // The same, in a word, at the head of the conversation and under the agent's name.
  const word = down ? 'not running' : d.trouble !== null ? 'provider refused' : resting && !waits && (d.jobs.length > 0 || d.workers.length > 0) ? 'work running' : f.word;
  const tone = down || d.trouble !== null ? 'down' : waits ? 'needs' : word === 'resting' ? '' : 'active';
  const who = $('who'), state = $('state'), me = $('me-name'), meState = $('me-state'), face = $('face');
  if (who.textContent !== f.name) who.textContent = f.name;
  if (me.textContent !== f.name) me.textContent = f.name;
  if (state.textContent !== word) state.textContent = word;
  if (state.className !== tone) state.className = tone;
  if (state.dataset.tone !== hue) state.dataset.tone = hue;
  if (face.dataset.tone !== hue) face.dataset.tone = hue;
  const under = d.own && !resting ? `${word} · its own time` : word;
  if (meState.textContent !== under) meState.textContent = under;
  const faceTone = `face ${tone === 'active' ? 'working' : tone}`;
  if (face.className !== faceTone) face.className = faceTone;
  if (open === null && side.dataset.mode === 'home' && tab === 'now') drawHome(f);
}

/** The agent's face, wherever it is drawn: its own picture, or its initial. The tab bears it too. */
let faceShown = '';
function drawFace(f: Frame): void {
  const src = f.avatar ?? `/icon.svg?n=${encodeURIComponent(f.name)}`;
  if (src === faceShown) return;
  faceShown = src;
  document.documentElement.style.setProperty('--face', `url("${src}")`);
  ($('icon') as HTMLLinkElement).href = src;
}

function take(f: Frame): void {
  frame = f;
  drawEntries(f);
  drawInbox(f);
  drawFoot(f);
  drawFace(f);
  drawDoing();
  drawAbout();
  // The tab is the agent's: its name, and a mark when something of it waits for the owner.
  const title = `${f.inbox.some((i) => i.need === 'needs') ? '● ' : ''}${f.name}`;
  if (document.title !== title) document.title = title;
  if (open === null) { if (side.dataset.mode !== 'item') drawHome(f); return; }
  // What is open is kept up with: how it stands, and a worker's steps as it goes on. One that left the list stays to be read, with nothing left to do about it.
  const still = f.inbox.find((i) => i.id === open!.id);
  drawStand(still ?? null);
  if (still === undefined) { side.querySelector('.acts .go')?.remove(); return; }
  const moved = still.stamp !== open.stamp;
  open = still;
  if (moved) look(still);
  const body = side.querySelector<HTMLElement>('.body');
  if (still.kind === 'worker' && still.ref !== undefined && body !== null && (moved || (still.need === 'working' && Date.now() - stepsAt > 3000))) void steps(still, body);
}

function connect(): void {
  source?.close();
  // A stream that begins again is sent everything again: what is here is brought into line with it (`reset`).
  source = new EventSource('/events');
  source.onmessage = (m) => { heard(true); try { take(JSON.parse(m.data as string) as Frame); } catch { /* a frame that cannot be read is passed over */ } };
  source.onopen = () => { heard(true); };
  source.onerror = () => { heard(false); };
}

setInterval(drawDoing, 1000);
// Away from the end, the way back to it is one press.
rows.addEventListener('scroll', () => { pinned = atEnd(rows); if (latest.hidden !== pinned) latest.hidden = pinned; }, { passive: true });
if (typeof ResizeObserver !== 'undefined') {
  const hold = new ResizeObserver(() => { if (pinned) rows.scrollTop = rows.scrollHeight; });
  hold.observe(feed); hold.observe(rows);
}
latest.addEventListener('click', () => { toEnd(); line.focus(); });

function send(): void {
  const text = line.value;
  if (text.trim() === '' && attached.length === 0) return;
  line.value = '';
  fit();
  keepDraft();
  ready();
  // A slash and a word of small letters is a command, as at the terminal; two slashes send a line that begins with one.
  if (attached.length === 0 && /^\/[a-z]+( .*)?$/.test(text.trim())) { void run(text.trim()); return; }
  const images = attached.map((image) => image.path);
  attached = [];
  drawChips();
  const said = text.startsWith('//') ? text.slice(1) : text;
  const named = about === null ? said : `About the ${NOUN[about.kind]} “${about.title}”: ${said}`;
  about = null;
  drawAbout();
  toEnd();
  void post('/say', { text: named, images });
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
const sendNode = $('send');
const ready = (): void => { sendNode.classList.toggle('idle', line.value.trim() === '' && attached.length === 0); };
line.addEventListener('input', () => { fit(); keepDraft(); ready(); });
$('say').addEventListener('submit', (e) => { e.preventDefault(); send(); });
$('about-off').addEventListener('click', () => { about = null; drawAbout(); line.focus(); });
stop.addEventListener('click', () => { void post('/interrupt', {}); });
// A picture can be chosen as well as pasted or dropped.
const pick_file = $<HTMLInputElement>('file');
$('attach').addEventListener('click', () => { pick_file.click(); });
pick_file.addEventListener('change', () => { if (pick_file.files !== null) void attach(pick_file.files).then(() => { pick_file.value = ''; line.focus(); }); });
// With little room what stands beside the conversation is shown on asking.
$('beside').addEventListener('click', () => { const hide = !app.classList.contains('alone'); if (hide) closeSide(false); else { app.classList.remove('alone'); if (frame !== null) drawHome(frame); } });
tasks.addEventListener('click', () => {
  const on = !app.classList.contains('listed');
  listed(on);
  if (on) (railRow(roving) ?? railRows()[0])?.focus();
});

// The list is one stop for Tab: the arrow keys, Home and End go through it.
inbox.addEventListener('keydown', (e) => {
  const all = railRows(), at = all.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : -1;
  const next = all[to];
  if (at < 0 || next === undefined || to === at) return;
  e.preventDefault();
  next.focus();
});
inbox.addEventListener('focusin', (e) => {
  const id = (e.target as HTMLElement).dataset?.item;
  if (id === undefined) return;
  roving = id;
  for (const b of railRows()) b.tabIndex = b.dataset.item === id ? 0 : -1;
});

document.addEventListener('keydown', (e) => {
  if ($<HTMLDialogElement>('model-editor').open) return;
  // F6 goes from place to place: the list, the conversation's line, what is open.
  if (e.key === 'F6') {
    const places: (HTMLElement | null | undefined)[] = [railRow(roving) ?? railRows()[0], line, app.classList.contains('alone') ? null : side.querySelector<HTMLElement>('h2')];
    const there = places.filter((p): p is HTMLElement => p != null && p.offsetParent !== null);
    const at = there.findIndex((p) => p.closest('#rail, #talk, #side')?.contains(document.activeElement));
    const next = there[(at + (e.shiftKey ? there.length - 1 : 1)) % there.length];
    if (next !== undefined) { e.preventDefault(); next.focus(); }
    return;
  }
  if (e.key !== 'Escape') return;
  // Escape leaves the innermost thing first: the list laid over the conversation, what is open when focus is in it (or it lies over the conversation), and only then a turn in progress.
  if (app.classList.contains('listed')) { listed(false); tasks.focus(); return; }
  if (!app.classList.contains('alone') && (side.contains(document.activeElement) || narrow())) { closeSide(true); return; }
  if (frame?.busy) void post('/interrupt', {});
});

app.classList.add('alone');
side.dataset.mode = 'home';
try { line.value = sessionStorage.getItem(DRAFT) ?? ''; } catch { /* no draft was kept */ }
connect();
fit();
ready();
line.focus();
