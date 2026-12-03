import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_KIND, jobHistory, type JobRecord } from '../../body/jobs';
import { SUBAGENT_KIND, subagents, type Subagent } from '../../body/subagents';
import { journalSize, readEventsFrom, type JournalEvent } from '../../brain/journal';
import { OVER_KIND, TROUBLE_KIND, troubles } from '../../brain/trouble';
import { KNOWN_NOTES, knownOf, knownStart, knownStep, type KnownState } from '../../brain/known';
import type { Step } from '../../brain/pulse';
import { bodyRunning, holder, paths, readState, type Paths } from '../../stem/supervisor';
import { Follower } from '../talk';
import { describe, look } from '../tui/images';
import { Transcript, UNBORN, shortSha, stand, stateWord, type Alive, type Entry, type Standing } from '../tui/model';
import { lineage } from '../tui/talk';
import { clean } from '../tui/text';
import { beatOf, cacheUse } from '../tui/view';

// What the agent's page shows, made from the journal and the live pulse by the terminal client's own code.
//
// Nothing about the agent is worked out here a second time: the conversation is the terminal's
// `Transcript` and where the agent stands is its `Standing` (docs/plans/2026-12-01-web-page-design.md).
// What differs is how it is handed on. The terminal draws an entry into rows of a width; a browser
// is sent the entry itself, as what it is (who spoke, the words, a tool's call and what it gave
// back, when), and lays it out as a page does. So nothing is cut to a column, and a tool's output
// is there to be opened. What this adds beside is what a terminal has no room for: one list of
// everything there is to look at, by whether it needs the owner, and one line that always says
// what the body is doing, also when no turn is under way.

/** How far back the conversation is read when the server starts: further than the terminal client reads it on attaching, since a page is scrolled back through. */
const HISTORY_BYTES = 2_000_000;
/** The most of a call's arguments, and of what it returned, that is kept for a browser to open. */
const CALL_CHARS = 200_000;
/** How many calls are kept so. */
const CALLS_KEPT = 2_000;
/** A line that names a kept image in a message, wherever in the message it stands (keeper/tui/images.ts names them so). */
const IMAGE_LINE = /^\[image: (memory\/images\/[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|webp))\]$/;
/** The note in which the body says which account the agent is on GitHub (body/github-account.ts). */
const GITHUB_ACCOUNT = 'github.account.v1';
/** How many of the things it was told of on GitHub are kept, the latest. */
const GITHUB_SEEN = 40;
/** The most of the agenda that is sent: more than that is no agenda to read. */
const AGENDA_SHOWN = 80;
/** A pulse may be left behind when the body stops without clearing it. */
const STALE_PULSE_MS = 120_000;

/** One thing there is to look at. `need` is how it stands for the owner, and what the inbox is sorted by. */
export interface Item {
  id: string;
  kind: 'conversation' | 'worker' | 'job';
  title: string;
  /** One line under the title. */
  about: string;
  /** At the right of the title: how long, how many turns, what to do. */
  mark: string;
  /** `ended`: over, and for the page to tell from `resting` by whether its owner has looked (it remembers that, the server does not). */
  need: 'needs' | 'working' | 'ended' | 'resting';
  /** What changes when there is something new to look at in it. */
  stamp: string;
  /** For a mutation: the commit; for a worker: its name. */
  ref?: string;
  /** For a worker: who it is, at what tier, what it was given to do, and how many turns it has taken. */
  worker?: { who: string; tier: string; task: string; turns: number };
  /** For a job: the command it runs and where, as the agent started it. */
  runs?: { command: string; cwd: string };
}

/** One segment of the line at the bottom. `tone` is a colour of the terminal's palette. */
export interface Segment {
  id: 'model' | 'status' | 'workspace' | 'generations' | 'needs' | 'working' | 'cache' | 'usage' | 'memory' | 'offers';
  text: string;
  tone: 'paper' | 'deep' | 'slab' | 'plain' | 'warn' | 'good' | 'amber';
}

/** The live request metadata sent to the browser. Times are in milliseconds. */
export interface Activity { step: Step; asked: number; received: number }

export interface Frame {
  name: string;
  word: string;
  /** When the turn in progress began, in ms, or null at rest: the page counts the time itself. */
  since: number | null;
  busy: boolean;
  activity: Activity | null;
  inbox: Item[];
  left: Segment[];
  right: Segment[];
  /** The first entry still kept, and the entries that are new or changed for this browser since its last frame. */
  first: number;
  removed?: number[];
  reset?: boolean;
  /** `at`: when it happened, in ms, or null where the journal did not say. `open`: part of a turn of the agent's own that is still going on. */
  entries: { id: number; rev: number; at: number | null; open?: true; e: Shown }[];
  /** What the body is doing that no turn shows: see `Doing`. */
  doing: Doing;
  /** What the agent means to do, what waits for the owner first: its agenda as it stands. */
  agenda: Task[];
  github: GitHub;
  /** What failed in the agent's own working in the last day, the latest first. */
  issues: Issue[];
  /** Where the agent's own picture is served, with what changes when the picture does; null when it has none. */
  avatar: string | null;
}

/** A tool's call as a browser is sent it: the arguments and what came back, as far as the transcript keeps them. */
export interface ShownTool { kind: 'tool'; call: string; name: string; args: string; status: 'running' | 'ok' | 'failed' | 'cut short'; ms: number | null; output: string }

/** An entry of the conversation as a browser is sent it: what it is, and never how wide. */
export type Shown =
  /** `via`: the channel the owner's words came by when it was not this page or a terminal, as a sensor that made sure of the sender names it. */
  | { kind: 'owner'; text: string; images: { path: string; label: string }[]; state?: 'held' | 'pending' | 'queued'; elsewhere?: true; via?: string }
  | { kind: 'reply'; text: string; aside?: true; first?: true }
  | { kind: 'reasoning'; text: string }
  | ShownTool
  | { kind: 'notice'; tone: 'good' | 'warn'; title: string; move?: readonly [string, string]; lead: string; body: string }
  | { kind: 'quiet'; label: string; text: string; images?: { path: string; label: string }[] }
  | { kind: 'warning' | 'note'; text: string }
  | { kind: 'page'; title: string; text: string[]; tools: ShownTool[] };

/**
 * One thing the agent means to do, as its agenda holds it (brain/known.ts): what it is, how it
 * stands, and its next step where the agent set one down. `asks`: it waits for the owner's word.
 */
export interface Task {
  mark: string;
  text: string;
  status: 'asks' | 'queued' | 'waiting' | 'open';
  next: string;
  outcome: string;
  /** An idea of the agent's own, not something it was asked for. */
  own: boolean;
  /** When it last moved, in ms. */
  at: number | null;
  /** The mark of the thing this one comes after, where the agent set that down: it is taken up when that one is closed. */
  after?: string;
}

/** Something that failed in the agent's own working in the last day and is not over (brain/trouble.ts): where, what it said, how often, and when first and last. */
export interface Issue { where: string; text: string; times: number; first: number; last: number }

/** The agent on GitHub, as far as its journal says: the account it acts as, and what it was told of there lately. */
export interface GitHub {
  login: string | null;
  seen: { at: number | null; what: string; repo: string; number: number | null; title: string; pull: boolean }[];
}

/**
 * What the body is doing beside the turn, which the conversation does not show: a request that
 * failed and will be tried again, a tool that runs, a mutation the stem is judging, the jobs and
 * workers left running, and whether the turn is one of the agent's own time.
 */
export interface Doing {
  trouble: { message: string; failures: number; retryAt: number | null } | null;
  tool: string | null;
  mutation: string | null;
  jobs: string[];
  workers: string[];
  own: boolean;
  /** What the agent set itself to take up next and when, in ms: the soonest of what waits for a time. Null where nothing waits for one. */
  next: { at: number; text: string; mark: string } | null;
}

const ORDER: Record<Item['need'], number> = { needs: 0, working: 1, ended: 2, resting: 3 };

/** The individual's own name: a line `name: …` in a file of its soul, else a first-level heading of a word or two. As the terminal has it. */
function nameOf(soul: string): string | null {
  try {
    for (const file of ['identity.md', 'SOUL.md']) {
      if (!existsSync(join(soul, file))) continue;
      const text = readFileSync(join(soul, file), 'utf8');
      const named = /^name:\s*(.+)$/im.exec(text)?.[1] ?? /^#\s+(\S+(?:\s+\S+)?)\s*$/m.exec(text)?.[1];
      if (named !== undefined) return clean(named).slice(0, 40);
    }
  } catch { /* unnamed */ }
  return null;
}

export class Session {
  readonly p: Paths;
  private transcript = new Transcript();
  private standing: Standing = UNBORN;
  private follower: Follower;
  private shown = new Set<string>();
  private workers = new Map<string, Subagent>();
  private jobs = new Map<string, JobRecord>();
  private activity: Activity | null = null;
  /** Requests from before the latest body start or journaled end are no longer in flight. */
  private pulseBoundary = -Infinity;
  /** The calls of the conversation as they were made and answered, whole up to `CALL_CHARS`: what a browser asks for when a step is opened. */
  private readonly calls = new Map<string, { args: string; output: string | null }>();
  private readonly github: GitHub = { login: null, seen: [] };
  /** The notes of what failed and of what is over again, of the last days: what the issues are worked out from. */
  private failed: JournalEvent[] = [];
  /** What the agent knows and means to do, folded from its notes as the body folds them. */
  private readonly known: KnownState = knownStart();
  /** What a message that reached the agent through a sensor held beside the line the terminal makes of it: its words whole and its images, by the entry's number; and whether it is the owner's own word. */
  private readonly brought = new Map<number, { text: string; images: string[]; owner: string | null }>();
  /** When each entry of the transcript came, in ms, by its number. */
  private readonly came = new Map<number, number>();
  /** Bumped whenever anything a frame is made of may have changed. */
  version = 0;

  constructor(readonly root: string, private readonly env: Record<string, string | undefined> = process.env, private readonly now: () => number = Date.now) {
    this.p = paths(root);
    const size = journalSize(this.p.journal);
    const from = Math.max(0, size - HISTORY_BYTES);
    let before: JournalEvent[] = [];
    try { before = readEventsFrom(this.p.journal, from); } catch { /* a journal that cannot be read has no history to show */ }
    if (from > 0) {
      this.agendaBefore(from);
      this.standing = { ...UNBORN, ...lineage(this.p.journal, from) };
      this.transcript.truncated = true;
    }
    for (const e of before) this.take(e, false);
    this.shown = new Set(before.map((e) => e.id));
    this.follower = new Follower(this.p.journal, size);
    if (this.standing.current === null) {
      try {
        const current = readState(this.p).current;
        this.standing = { ...this.standing, current, known: this.standing.known.includes(current) ? this.standing.known : [...this.standing.known, current] };
      } catch { /* never started here */ }
    }
    this.activity = this.readActivity();
  }

  private take(e: JournalEvent, live: boolean): void {
    const before = this.transcript.entries.at(-1)?.id ?? -1;
    this.transcript.add(e, this.standing, live);
    const at = Date.parse(e.ts);
    if (Number.isFinite(at)) for (let i = this.transcript.entries.length - 1; i >= 0 && this.transcript.entries[i]!.id > before; i--) this.came.set(this.transcript.entries[i]!.id, at);
    this.keepBrought(e, before);
    this.keepCall(e);
    try { knownStep(this.known, e); } catch { /* a note of a shape nobody foresaw changes nothing */ }
    this.onGitHub(e);
    this.onTrouble(e);
    if (e.type === 'note' && e.kind === SUBAGENT_KIND) for (const [name, s] of subagents([e])) this.workers.set(name, s);
    if (e.type === 'note' && e.kind === JOB_KIND) for (const [name, job] of jobHistory([e])) this.jobs.set(name, job);
    try { this.standing = stand(this.standing, e); } catch { /* an event of a shape nobody foresaw changes nothing */ }
    if (e.type === 'generation.started' || e.type === 'assistant' || e.type === 'turn.interrupted'
      || (e.type === 'note' && e.kind === 'turn.failed')) {
      if (Number.isFinite(at)) this.pulseBoundary = at;
    }
    this.version += 1;
  }

  private readActivity(): Activity | null {
    const s = this.standing;
    if (s.mutation !== null || s.tool !== null) return null;
    try {
      const beat = beatOf(readFileSync(this.p.pulse, 'utf8'));
      if (beat === null) return null;
      const { at, asked, step, received } = beat;
      const now = this.now();
      if (asked <= this.pulseBoundary || asked < (s.since ?? -Infinity) || asked > at
        || at > now || now - at >= STALE_PULSE_MS || !Number.isSafeInteger(received)) return null;
      if (step !== 'asked' && step !== 'receiving' && step !== 'reasoning' && step !== 'writing' && step !== 'calling') return null;
      const alive = this.alive();
      return alive.supervisor && alive.body ? { step, asked, received } : null;
    } catch { return null; }
  }

  /** Reads new journal entries and live model activity. Returns whether a frame changed. */
  poll(): boolean {
    const before = this.version;
    const fresh = this.follower.poll().filter((e) => !this.shown.has(e.id));
    if (this.shown.size > 0 && fresh.length > 0) this.shown = new Set();
    for (const e of fresh) this.take(e, true);
    const activity = this.readActivity();
    if (activity?.step !== this.activity?.step || activity?.asked !== this.activity?.asked || activity?.received !== this.activity?.received) {
      this.activity = activity;
      this.version += 1;
    }
    return this.version !== before;
  }

  /** The owner's line, shown at once as on its way: the journal has it a moment later. */
  said(message: string): void {
    const before = this.transcript.entries.at(-1)?.id ?? -1;
    this.transcript.say(message);
    for (const e of this.transcript.entries) if (e.id > before) this.came.set(e.id, this.now());
    this.version += 1;
  }

  /**
   * The agenda as it stood where the conversation shown begins: the notes it is made of, read from
   * the part of the journal that is not shown. Only the lines that are such notes are parsed, so a
   * journal of months is passed over at the speed it is read. (Whether a question was already put to
   * the owner is told by the replies, which are not read here: the page does not show that.)
   */
  private agendaBefore(end: number): void {
    const marks = [...KNOWN_NOTES, GITHUB_ACCOUNT, TROUBLE_KIND, OVER_KIND].map((kind) => `"kind":"${kind}"`);
    let fd: number;
    try { fd = openSync(this.p.journal, 'r'); } catch { return; }
    try {
      const chunk = Buffer.alloc(4 * 1024 * 1024), decoder = new TextDecoder();
      let at = 0, rest = '';
      while (at < end) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, end - at), at);
        if (n <= 0) break;
        at += n;
        const lines = (rest + decoder.decode(chunk.subarray(0, n), { stream: true })).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          if (!(line.includes('"type":"note"') && marks.some((mark) => line.includes(mark))) && !line.includes('"source":"agent:github"')) continue;
          try { const e = JSON.parse(line) as JournalEvent; knownStep(this.known, e); this.onGitHub(e); this.onTrouble(e); } catch { /* a line that is no event is passed over */ }
        }
      }
    } catch { /* what could be read stands */ } finally { closeSync(fd); }
  }

  private onTrouble(e: JournalEvent): void {
    if (e.type !== 'note' || (e.kind !== TROUBLE_KIND && e.kind !== OVER_KIND)) return;
    this.failed.push(e);
    // Only a day of them is shown: what is older than two is let go, a few hundred at a time.
    if (this.failed.length > 4000) { const floor = this.now() - 2 * 86_400_000; this.failed = this.failed.filter((x) => Date.parse(x.ts) >= floor).slice(-3000); }
  }

  private issues(): Issue[] {
    try {
      return troubles(this.failed, this.now() - 86_400_000).slice(0, 60).map((t) => ({ where: clean(t.where).slice(0, 80), text: clean(t.text).slice(0, 4000), times: t.times, first: Date.parse(t.first), last: Date.parse(t.last) }));
    } catch { return []; }
  }

  /** Takes from an event what it says of the agent on GitHub: which account it is, and what a sensor told it of there. */
  private onGitHub(e: JournalEvent): void {
    const f = e as unknown as Record<string, unknown>;
    if (e.type === 'note' && f.kind === GITHUB_ACCOUNT) {
      const login = (f.data as { login?: unknown } | null)?.login;
      if (typeof login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(login)) this.github.login = login;
      return;
    }
    if (e.type !== 'stimulus' || f.source !== 'agent:github' || typeof f.text !== 'string') return;
    // A sensor's stimulus is a title line, a line for the model, and what came as one line of JSON: only that last is read here.
    const line = f.text.split('\n').find((l) => l.startsWith('{'));
    let told: Record<string, unknown> = {};
    try { told = line === undefined ? {} : JSON.parse(line) as Record<string, unknown>; } catch { return; }
    const repo = typeof told.repository === 'string' && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(told.repository) ? told.repository : '';
    if (repo === '') return;
    const when = Date.parse(e.ts);
    this.github.seen.push({
      at: Number.isFinite(when) ? when : null, what: clean(f.text.split('\n')[0] ?? '').replace(/^GitHub\s+/i, '').replace(/\s+\d+$/, '').slice(0, 60), repo,
      number: typeof told.number === 'number' ? told.number : null, title: clean(typeof told.title === 'string' ? told.title : '').slice(0, 200), pull: told.pull === true,
    });
    if (this.github.seen.length > GITHUB_SEEN) this.github.seen.splice(0, this.github.seen.length - GITHUB_SEEN);
  }

  /** The agenda as a browser is sent it: what waits for the owner first, then what is ready, then what waits for something else; the latest first among equals. */
  private agenda(): Task[] {
    const RANK: Record<Task['status'], number> = { asks: 0, queued: 1, waiting: 2, open: 3 };
    const when = (text: string | undefined): number | null => { const at = Date.parse(text ?? ''); return Number.isFinite(at) ? at : null; };
    let open;
    try { open = knownOf(this.known).intentions; } catch { return []; }
    const marks = new Map(open.map((i) => [i.id, i.mark]));
    return open.map((i): Task => ({
      mark: i.mark, text: clean(i.text).slice(0, 600), status: i.waits ? 'asks' : i.work?.status ?? 'open',
      next: clean(i.work?.next ?? '').slice(0, 600), outcome: clean(i.work?.outcome ?? '').slice(0, 400),
      own: i.origin === 'own', at: when(i.work?.at) ?? when(i.at),
      ...(i.work?.after !== undefined && marks.has(i.work.after) ? { after: marks.get(i.work.after)! } : {}),
    })).sort((a, b) => RANK[a.status] - RANK[b.status] || (b.at ?? 0) - (a.at ?? 0)).slice(0, AGENDA_SHOWN);
  }

  /**
   * A message a sensor brought (a chat, a mail) is one quiet line at a terminal. A page has room
   * for the words and for the pictures that came with it; and what came by a channel whose sensor
   * made sure it is the owner (a source `owner:…`, body/sensors.ts) is the owner's word, and is
   * shown as that. What the sensor told the model to do with the message is not shown.
   */
  private keepBrought(e: JournalEvent, before: number): void {
    const f = e as unknown as Record<string, unknown>;
    if (e.type !== 'stimulus' || typeof f.source !== 'string' || typeof f.text !== 'string' || f.source === 'terminal') return;
    const entry = this.transcript.entries.findLast((x) => x.id > before && x.kind === 'quiet');
    if (entry === undefined) return;
    const lines = f.text.split('\n');
    const images = lines.flatMap((line) => { const m = IMAGE_LINE.exec(line); return m === null ? [] : [m[1]!]; });
    let told: Record<string, unknown> = {};
    try { const json = lines.find((line) => line.startsWith('{')); if (json !== undefined) told = JSON.parse(json) as Record<string, unknown>; } catch { /* a message of another shape has no words set apart */ }
    const text = typeof told.content === 'string' ? told.content : typeof told.text === 'string' ? told.text : '';
    const owner = f.source.startsWith('owner:') ? f.source.slice('owner:'.length) : null;
    if (images.length === 0 && (owner === null || text === '')) return;
    this.brought.set(entry.id, { text: clean(text).slice(0, 60_000), images, owner: owner === null ? null : clean(owner).slice(0, 40) });
  }

  private keepCall(e: JournalEvent): void {
    const f = e as unknown as Record<string, unknown>;
    if (typeof f.callId !== 'string') return;
    const whole = (value: unknown): string => {
      let text = '';
      try { text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? ''; } catch { /* said as nothing */ }
      return text.length > CALL_CHARS ? `${text.slice(0, CALL_CHARS)}\n[... ${text.length - CALL_CHARS} more characters are in the journal ...]` : text;
    };
    if (e.type === 'tool.intent') {
      this.calls.set(f.callId, { args: clean(whole(f.args)), output: null });
      // As many as the transcript keeps entries: the oldest go first.
      if (this.calls.size > CALLS_KEPT) for (const id of this.calls.keys()) { this.calls.delete(id); if (this.calls.size <= CALLS_KEPT) break; }
    } else if (e.type === 'tool.result') {
      const call = this.calls.get(f.callId);
      if (call !== undefined) call.output = clean(whole(f.output));
    }
  }

  /** One call whole, as far as it is kept: its arguments as they were given, and what came back. */
  call(id: string): { args: string; output: string | null } | null { return this.calls.get(id) ?? null; }

  /** The individual's own name, or what it is called until it has one. */
  name(): string { return nameOf(this.p.soul) ?? 'the agent'; }

  alive(): Alive {
    try { return { supervisor: holder(this.p.lock) !== null, body: bodyRunning(this.p.child) }; } catch { return { supervisor: false, body: false }; }
  }

  /** Whether an interrupt now would stop anything: as the terminal decides it. */
  interruptible(alive = this.alive()): boolean {
    return alive.supervisor && alive.body && this.standing.turn.busy && this.standing.mutation === null;
  }

  private inbox(word: string): Item[] {
    const s = this.standing;
    const items: Item[] = [{
      id: 'conversation', kind: 'conversation', title: nameOf(this.p.soul) ?? 'the agent', about: 'the conversation', mark: word,
      need: word === 'waiting for you' ? 'needs' : s.turn.busy || s.mutation !== null ? 'working' : 'resting', stamp: `${this.transcript.entries.at(-1)?.id ?? 0}`,
    }];
    for (const w of this.workers.values()) {
      const kind = w.who === undefined ? (w.reader ? 'own · no hands' : 'own') : `${w.who} · ${w.tier ?? 'standard'}`;
      const running = w.state === 'running' || w.state === 'queued';
      // One that is over and was closed, or is the agent's own and was told of, is kept in the list only while it rests or has something to show.
      if (!running && w.resting !== true && w.closed !== undefined) continue;
      items.push({
        id: `worker:${w.name}`, kind: 'worker', title: clean(w.name), ref: w.name, about: kind,
        mark: w.state === 'queued' ? 'waits for a place' : running ? 'working' : w.resting === true ? `rests · ${w.turns ?? 0} turn${w.turns === 1 ? '' : 's'}` : clean(w.outcome ?? 'ended'),
        need: running ? 'working' : 'ended', stamp: `${w.state}:${w.turns ?? 0}:${w.outcome ?? ''}`,
        worker: { who: clean(w.who ?? 'its own'), tier: clean(w.who === undefined ? '' : w.tier ?? 'standard'), task: clean(w.task ?? '').slice(0, 1200), turns: w.turns ?? 0 },
      });
    }
    for (const job of this.jobs.values()) {
      if (job.state !== 'running') continue;
      items.push({ id: `job:${job.name}`, kind: 'job', title: clean(job.name), about: 'left running', mark: 'job', need: 'working', stamp: job.state, runs: { command: clean(job.command).slice(0, 20_000), cwd: clean(job.cwd) } });
    }
    return items.sort((a, b) => ORDER[a.need] - ORDER[b.need]);
  }

  private segments(inbox: Item[], word: string): Pick<Frame, 'left' | 'right'> {
    const s = this.standing;
    const order = s.current === null ? 0 : s.known.indexOf(s.current) + 1;
    const needs = inbox.filter((i) => i.need === 'needs').length;
    const working = inbox.filter((i) => i.need === 'working').length;
    const cached = s.usage === null ? '' : cacheUse(s.usage.input, s.usage.cached);
    const share = s.usage !== null && s.usage.cached !== null && s.usage.input > 0 ? s.usage.cached / s.usage.input : null;
    const left: Segment[] = [
      { id: 'model', text: clean(this.env.TENERAL_MODEL ?? '') || 'no model', tone: 'paper' },
      { id: 'status', text: word, tone: 'deep' },
      { id: 'workspace', text: clean(this.env.TENERAL_HOST_DIR ?? this.root), tone: 'slab' },
      { id: 'generations', text: s.current === null ? 'generations' : `${order > 0 ? `generation ${order} · ` : ''}${shortSha(s.current)}`, tone: 'plain' },
    ];
    const right: Segment[] = [];
    if (needs > 0) right.push({ id: 'needs', text: `${needs} need${needs === 1 ? 's' : ''} you`, tone: 'warn' });
    if (working > 0) right.push({ id: 'working', text: `${working} working`, tone: 'plain' });
    if (cached !== '') right.push({ id: 'cache', text: cached, tone: share === null ? 'plain' : share >= 0.7 ? 'good' : share < 0.3 ? 'warn' : 'amber' });
    right.push(
      { id: 'usage', text: s.usage === null ? 'usage' : `${Math.round((s.usage.input + s.usage.output) / 100) / 10}k tokens`, tone: 'slab' },
      { id: 'memory', text: 'memory', tone: 'plain' },
      { id: 'offers', text: 'offers', tone: 'plain' },
    );
    return { left, right };
  }

  /** An entry as a browser is sent it. */
  private entry(e: Entry): Shown {
    const tool = (t: Extract<Entry, { kind: 'tool' }>): ShownTool => ({ kind: 'tool', call: t.callId, name: t.name, args: t.args, status: t.status, ms: t.ms, output: t.output });
    switch (e.kind) {
      case 'owner': {
        const images = e.images.map((path) => { const kept = look(this.root, path); return { path, label: kept === null ? 'not kept any more' : describe(kept) }; });
        const state = e.held ? 'held' as const : e.pending ? 'pending' as const : e.queued ? 'queued' as const : undefined;
        return { kind: 'owner', text: e.text, images, ...(state === undefined ? {} : { state }), ...(e.elsewhere ? { elsewhere: true as const } : {}) };
      }
      case 'reply': return { kind: 'reply', text: e.text.toWellFormed(), ...(e.aside ? { aside: true as const } : {}), ...(e.first ? { first: true as const } : {}) };
      case 'reasoning': return { kind: 'reasoning', text: e.text };
      case 'tool': return tool(e);
      case 'notice': return { kind: 'notice', tone: e.tone, title: e.title, ...(e.move === undefined ? {} : { move: e.move }), lead: e.lead, body: e.body };
      case 'quiet': {
        const b = this.brought.get(e.id);
        if (b === undefined) return { kind: 'quiet', label: e.label, text: e.text };
        const images = b.images.map((path) => { const kept = look(this.root, path); return { path, label: kept === null ? 'not kept any more' : describe(kept) }; });
        if (b.owner !== null) return { kind: 'owner', text: b.text, images, via: b.owner };
        return { kind: 'quiet', label: e.label, text: e.text, ...(images.length === 0 ? {} : { images }) };
      }
      case 'warning': return { kind: 'warning', text: e.text };
      case 'note': return { kind: 'note', text: e.text };
      case 'page': return { kind: 'page', title: e.title, text: e.text, tools: (e.tools ?? []).map(tool) };
    }
  }

  /** The agent's own picture, where it keeps one: a file `avatar` of its soul, square, of its face, since it is shown small. */
  avatarFile(): string | null {
    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) { const file = join(this.p.soul, `avatar.${ext}`); try { if (statSync(file).isFile()) return file; } catch { /* not there */ } }
    return null;
  }

  /** Where a browser asks for the picture: the address changes when the file does, so it is kept as long as it is the same. */
  private avatarVersion(): string | null {
    const file = this.avatarFile();
    if (file === null) return null;
    try { const st = statSync(file); return `/avatar?v=${Math.floor(st.mtimeMs)}-${st.size}`; } catch { return null; }
  }

  /** The soonest thing the agent told itself to look at again, of what waits for a time and for nothing else. */
  private nextUp(): Doing['next'] {
    try {
      const waits = knownOf(this.known).intentions.flatMap((i) => {
        const w = i.work;
        if (w === undefined || w.status !== 'waiting' || w.after !== undefined || w.checkAt === undefined) return [];
        return [{ at: w.checkAt, text: clean(w.next || i.text).slice(0, 300), mark: i.mark }];
      });
      return waits.sort((a, b) => a.at - b.at)[0] ?? null;
    } catch { return null; }
  }

  private doing(): Doing {
    const s = this.standing;
    return {
      trouble: s.trouble, tool: s.tool?.name ?? null, mutation: s.mutation === null ? null : shortSha(s.mutation),
      jobs: [...this.jobs.values()].filter((job) => job.state === 'running').map((job) => clean(job.name)),
      workers: [...this.workers.values()].filter((w) => w.state === 'running' || w.state === 'queued').map((w) => clean(w.name)),
      own: s.background, next: this.nextUp(),
    };
  }

  /**
   * What one browser is to be shown now: everything but the conversation whole, and of the
   * conversation the entries that are new or changed since `sent`. `sent` is that browser's record
   * of what it has, by entry and revision, and is brought up to date.
   */
  frame(sent: Map<number, number>): Frame {
    const entries: Frame['entries'] = [];
    const kept = new Set<number>();
    for (const e of this.transcript.entries as Entry[]) {
      kept.add(e.id);
      if (sent.get(e.id) === e.rev) continue;
      sent.set(e.id, e.rev);
      let shown: Shown;
      try { shown = this.entry(e); } catch { continue; /* an entry of a shape nobody foresaw is not shown */ }
      entries.push({ id: e.id, rev: e.rev, at: this.came.get(e.id) ?? null, ...(e.open ? { open: true as const } : {}), e: shown });
    }
    for (const id of this.came.keys()) if (!kept.has(id)) this.came.delete(id);
    for (const id of this.brought.keys()) if (!kept.has(id)) this.brought.delete(id);
    const removed = [...sent.keys()].filter(id => !kept.has(id));
    for (const id of removed) sent.delete(id);
    const s = this.standing;
    const alive = this.alive();
    const word = stateWord(s, alive);
    const inbox = this.inbox(word);
    return {
      name: nameOf(this.p.soul) ?? 'the agent', word, since: s.since, busy: this.interruptible(alive),
      activity: alive.supervisor && alive.body ? this.activity : null, inbox, ...this.segments(inbox, word),
      first: this.transcript.entries[0]?.id ?? 0, entries, ...(removed.length ? { removed } : {}),
      doing: this.doing(), agenda: this.agenda(), github: { login: this.github.login, seen: this.github.seen.slice().reverse() }, issues: this.issues(), avatar: this.avatarVersion(),
    };
  }
}
