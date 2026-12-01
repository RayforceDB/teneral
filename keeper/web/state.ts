import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_KIND, jobHistory, type JobRecord } from '../../body/jobs';
import { SUBAGENT_KIND, subagents, type Subagent } from '../../body/subagents';
import { journalSize, readEventsFrom, type JournalEvent } from '../../brain/journal';
import { chooseApproval, readApproval } from '../../immune/approval';
import { holder, paths, readState, type Paths } from '../../stem/supervisor';
import { Follower } from '../talk';
import { look } from '../tui/images';
import { Transcript, UNBORN, shortSha, stand, stateWord, type Alive, type Entry, type Standing } from '../tui/model';
import { lineage } from '../tui/talk';
import { clean, type Line } from '../tui/text';
import { glyphs } from '../tui/theme';
import { cacheUse, entryRows, gap, type Look } from '../tui/view';

// What the agent's page shows, made from the journal by the terminal client's own code.
//
// The page is the terminal client with more room (docs/plans/2026-12-01-web-page-design.md), so
// nothing is worked out here a second time: the conversation is the terminal's `Transcript`, where
// the agent stands is its `Standing`, and an entry is drawn by `entryRows`, at whatever width a
// browser's pane has. What this adds is what a terminal has no room for: one list of everything
// there is to look at, by whether it needs the owner.

/** How far back the conversation is read when the server starts: as the terminal client reads it on attaching. */
const HISTORY_BYTES = 256_000;

/** One thing there is to look at. `need` is how it stands for the owner, and what the inbox is sorted by. */
export interface Item {
  id: string;
  kind: 'conversation' | 'mutation' | 'worker' | 'job';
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
}

/** One segment of the line at the bottom. `tone` is a colour of the terminal's palette. */
export interface Segment { text: string; tone: 'paper' | 'deep' | 'slab' | 'plain' | 'warn' | 'good' | 'amber' }

export interface Frame {
  name: string;
  word: string;
  /** When the turn in progress began, in ms, or null at rest: the page counts the time itself. */
  since: number | null;
  busy: boolean;
  inbox: Item[];
  left: Segment[];
  right: Segment[];
  /** The first entry still kept, and the entries that are new or changed for this browser since its last frame. */
  first: number;
  /** `gap`: the empty rows the terminal leaves before it. */
  entries: { id: number; rev: number; gap: number; rows: Line[] }[];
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
  private readonly g = glyphs(true);
  /** Bumped whenever anything a frame is made of may have changed. */
  version = 0;

  constructor(readonly root: string, private readonly env: Record<string, string | undefined> = process.env, private readonly now: () => number = Date.now) {
    this.p = paths(root);
    const size = journalSize(this.p.journal);
    const from = Math.max(0, size - HISTORY_BYTES);
    let before: JournalEvent[] = [];
    try { before = readEventsFrom(this.p.journal, from); } catch { /* a journal that cannot be read has no history to show */ }
    if (from > 0) {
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
  }

  private take(e: JournalEvent, live: boolean): void {
    this.transcript.add(e, this.standing, live);
    if (e.type === 'note' && e.kind === SUBAGENT_KIND) for (const [name, s] of subagents([e])) this.workers.set(name, s);
    if (e.type === 'note' && e.kind === JOB_KIND) for (const [name, job] of jobHistory([e])) this.jobs.set(name, job);
    try { this.standing = stand(this.standing, e); } catch { /* an event of a shape nobody foresaw changes nothing */ }
    this.version += 1;
  }

  /** Reads what was added to the journal. Returns whether anything was. */
  poll(): boolean {
    const fresh = this.follower.poll().filter((e) => !this.shown.has(e.id));
    if (this.shown.size > 0 && fresh.length > 0) this.shown = new Set();
    for (const e of fresh) this.take(e, true);
    return fresh.length > 0;
  }

  /** The owner's line, shown at once as on its way: the journal has it a moment later. */
  said(message: string): void {
    this.transcript.say(message);
    this.version += 1;
  }

  alive(): Alive {
    try { return { supervisor: holder(this.p.lock) !== null, body: existsSync(this.p.child) }; } catch { return { supervisor: false, body: false }; }
  }

  /** Whether an interrupt now would stop anything: as the terminal decides it. */
  interruptible(): boolean {
    const alive = this.alive();
    return alive.supervisor && alive.body && this.standing.turn.busy && this.standing.mutation === null;
  }

  private look(): Look {
    return { g: this.g, tools: false, image: (path) => look(this.root, path) };
  }

  /** The commit a mutation waits for the owner's approval of, with its first line and what it changes outside the body; null when none waits. */
  waiting(): { commit: string; subject: string; changes: string[] } | null {
    const approval = readApproval(this.root);
    if (approval.asked === undefined || approval.asked === approval.approved || approval.asked === this.standing.current) return null;
    const chosen = chooseApproval(this.root, '', this.standing.current ?? undefined);
    return 'why' in chosen ? null : chosen;
  }

  inbox(): Item[] {
    const s = this.standing;
    const word = stateWord(s, this.alive());
    const items: Item[] = [{
      id: 'conversation', kind: 'conversation', title: nameOf(this.p.soul) ?? 'the agent', about: 'the conversation', mark: word,
      need: word === 'waiting for you' ? 'needs' : s.turn.busy || s.mutation !== null ? 'working' : 'resting', stamp: `${this.transcript.entries.at(-1)?.id ?? 0}`,
    }];
    const waits = this.waiting();
    if (waits !== null) {
      items.push({
        id: `mutation:${waits.commit}`, kind: 'mutation', title: `mutation ${shortSha(waits.commit)}`, mark: 'approve?', need: 'needs', stamp: waits.commit, ref: waits.commit,
        about: waits.changes.length === 0 ? clean(waits.subject) : `${waits.changes.length} path${waits.changes.length === 1 ? '' : 's'} outside the body`,
      });
    }
    for (const w of this.workers.values()) {
      const kind = w.who === undefined ? (w.reader ? 'own · no hands' : 'own') : `${w.who} · ${w.tier ?? 'standard'}`;
      const running = w.state === 'running' || w.state === 'queued';
      // One that is over and was closed, or is the agent's own and was told of, is kept in the list only while it rests or has something to show.
      if (!running && w.resting !== true && w.closed !== undefined) continue;
      items.push({
        id: `worker:${w.name}`, kind: 'worker', title: clean(w.name), ref: w.name, about: kind,
        mark: w.state === 'queued' ? 'waits for a place' : running ? 'working' : w.resting === true ? `rests · ${w.turns ?? 0} turn${w.turns === 1 ? '' : 's'}` : clean(w.outcome ?? 'ended'),
        need: running ? 'working' : 'ended', stamp: `${w.state}:${w.turns ?? 0}:${w.outcome ?? ''}`,
      });
    }
    for (const job of this.jobs.values()) {
      if (job.state !== 'running') continue;
      items.push({ id: `job:${job.name}`, kind: 'job', title: clean(job.name), about: 'left running', mark: 'job', need: 'working', stamp: job.state });
    }
    return items.sort((a, b) => ORDER[a.need] - ORDER[b.need]);
  }

  private segments(inbox: Item[]): Pick<Frame, 'left' | 'right'> {
    const s = this.standing;
    const order = s.current === null ? 0 : s.known.indexOf(s.current) + 1;
    const needs = inbox.filter((i) => i.need === 'needs').length;
    const working = inbox.filter((i) => i.need === 'working').length;
    const cached = s.usage === null ? '' : cacheUse(s.usage.input, s.usage.cached);
    const share = s.usage !== null && s.usage.cached !== null && s.usage.input > 0 ? s.usage.cached / s.usage.input : null;
    return {
      left: [
        { text: clean(this.env.TENERAL_MODEL ?? 'no model'), tone: 'paper' },
        { text: stateWord(s, this.alive()), tone: 'deep' },
        { text: clean(this.env.TENERAL_HOST_DIR ?? this.root), tone: 'slab' },
        ...(s.current === null ? [] : [{ text: `${order > 0 ? `generation ${order} · ` : ''}${shortSha(s.current)}`, tone: 'plain' as const }]),
      ],
      right: [
        ...(needs === 0 ? [] : [{ text: `${needs} need${needs === 1 ? 's' : ''} you`, tone: 'warn' as const }]),
        ...(working === 0 ? [] : [{ text: `${working} working`, tone: 'plain' as const }]),
        ...(cached === '' ? [] : [{ text: cached, tone: share === null ? 'plain' as const : share >= 0.7 ? 'good' as const : share < 0.3 ? 'warn' as const : 'amber' as const }]),
        ...(s.usage === null ? [] : [{ text: `${Math.round((s.usage.input + s.usage.output) / 100) / 10}k tokens`, tone: 'slab' as const }]),
      ],
    };
  }

  /**
   * What one browser is to be shown now: everything but the conversation whole, and of the
   * conversation the entries that are new or changed since `sent`, drawn `cols` wide. `sent` is
   * that browser's record of what it has, by entry and revision, and is brought up to date.
   */
  frame(cols: number, sent: Map<number, number>): Frame {
    const entries: Frame['entries'] = [];
    const lookAt = this.look();
    const kept = new Set<number>();
    let before: Entry | undefined;
    for (const e of this.transcript.entries as Entry[]) {
      const prev = before;
      before = e;
      kept.add(e.id);
      if (sent.get(e.id) === e.rev) continue;
      sent.set(e.id, e.rev);
      let rows: Line[] = [];
      try { rows = entryRows(e, cols, lookAt); } catch { /* an entry that cannot be drawn is not shown */ }
      entries.push({ id: e.id, rev: e.rev, gap: gap(prev, e), rows });
    }
    for (const id of [...sent.keys()]) if (!kept.has(id)) sent.delete(id);
    const inbox = this.inbox();
    const s = this.standing;
    return {
      name: nameOf(this.p.soul) ?? 'the agent', word: stateWord(s, this.alive()), since: s.since, busy: this.interruptible(), inbox, ...this.segments(inbox),
      first: this.transcript.entries[0]?.id ?? 0, entries,
    };
  }
}
