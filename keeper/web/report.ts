import { known, REMINDER_WITHDRAWN_KIND } from '../../brain/known';
import { closeSync, fstatSync, openSync, readSync, statfsSync } from 'node:fs';
import { readEventsFrom, type JournalEvent } from '../../brain/journal';
import { QUIET_REPLY } from '../../brain/quiet';
import { clean } from '../tui/text';

// What the agent did over a stretch of time, for its owner to read in one place: what it took on,
// what it finished and how, what it decided, what it sent out and what it became, what it said to
// the owner, and what went wrong. It is made from the journal alone and says nothing the journal
// does not: an owner had been reading this out of notes of a dozen kinds, the agenda, the list of
// offers and the conversation, and could not see a day whole.

/** How much of one text is sent: the page opens the conversation for the rest. */
const TEXT = 600;
const SAID = 4_000;
/** The most of one list. */
const MOST = 80;

export interface Report {
  from: number;
  to: number;
  /** How the stretch went, in numbers. */
  pulse: {
    requests: number; input: number; cached: number; output: number;
    turns: number; ownerLines: number; failures: number; generations: number;
    /** Bytes free where the install lies, and the journal's size; null where it cannot be asked. */
    free: number | null; journal: number;
  };
  /** What it set itself to do, or was asked to: each with how it stands at the end of the stretch. */
  took: { id: string; at: number; text: string; origin: string; own: boolean; state: 'done' | 'open' | 'waiting' | 'asks' | 'withdrawn'; next: string }[];
  /** What it closed, and how. */
  done: { at: number; text: string; how: string; evidence: string }[];
  /** What it decided or learned: a lesson, a skill mended or proposed, a tool kept or let go, a fact set down. */
  decided: { at: number; kind: 'lesson' | 'skill' | 'tool' | 'fact' | 'review'; title: string; text: string }[];
  /** What changed in the world: an offer sent, a mutation asked for, refused, a generation it became. */
  shipped: { at: number; kind: 'offer' | 'asked' | 'refused' | 'became' | 'back'; title: string; text: string; url?: string; commit?: string }[];
  /** What it said to its owner, newest first. */
  said: { id: string; at: number; text: string; cut: boolean }[];
  /** What the owner typed to it. */
  heard: { id: string; at: number; text: string }[];
  /** What failed, each kind once with how often. */
  wrong: { where: string; text: string; times: number; first: number; last: number }[];
  /** The workers it started and how each ended. */
  workers: { name: string; at: number; who: string; task: string; state: string; outcome: string }[];
  /** The last exam of its memory in the stretch, as shares; null when it sat none. */
  exam: { at: number; recall: number | null; held: number | null } | null;
}

/** Where in the journal the first event at or after a time begins, found by halving: lines lie in the order they were written. */
export function offsetAt(path: string, since: number): number {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return 0; }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(8192);
    /** The time of the first whole line at or after an offset; null past the end or where none can be read. */
    const timeAt = (offset: number): number | null => {
      let at = offset, text = '';
      // A line may be far longer than one read: go on until two line ends are seen.
      for (let i = 0; i < 4000 && at < size; i++) {
        const n = readSync(fd, buf, 0, buf.length, at);
        if (n <= 0) break;
        text += buf.toString('latin1', 0, n);
        at += n;
        const first = offset === 0 ? -1 : text.indexOf('\n');
        if (offset !== 0 && first < 0) continue;
        const line = text.slice(first + 1);
        const found = /"ts":"([^"]+)"/.exec(line);
        if (found !== null) return Date.parse(found[1]!);
        if (line.indexOf('\n') >= 0) return null;
      }
      return null;
    };
    let lo = 0, hi = size;
    while (hi - lo > 65_536) {
      const mid = Math.floor((lo + hi) / 2);
      const t = timeAt(mid);
      if (t === null || t >= since) hi = mid; else lo = mid;
    }
    return lo;
  } finally { closeSync(fd); }
}

const text = (value: unknown, most = TEXT): string => clean(typeof value === 'string' ? value : '').slice(0, most);
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});

export function reportOf(journal: string, root: string, since: number, now: number): Report {
  const events = readEventsFrom(journal, offsetAt(journal, since)).filter((e) => { const at = Date.parse(e.ts); return at >= since && at <= now; });
  const pulse: Report['pulse'] = { requests: 0, input: 0, cached: 0, output: 0, turns: 0, ownerLines: 0, failures: 0, generations: 0, free: null, journal: 0 };
  try { const s = statfsSync(root); pulse.free = Number(s.bavail) * Number(s.bsize); } catch { /* not told */ }
  try { const fd = openSync(journal, 'r'); try { pulse.journal = fstatSync(fd).size; } finally { closeSync(fd); } } catch { /* none */ }

  const took = new Map<string, Report['took'][number]>();
  const done: Report['done'] = [], decided: Report['decided'] = [], shipped: Report['shipped'] = [], said: Report['said'] = [], heard: Report['heard'] = [];
  const wrong = new Map<string, Report['wrong'][number]>();
  const workers = new Map<string, Report['workers'][number]>();
  let exam: Report['exam'] = null;
  const fail = (where: string, what: string, at: number): void => {
    // The same failure with another number or commit in it is the same failure.
    const key = `${where}\n${what.replace(/[0-9a-f]{7,}|\d+/g, '#').slice(0, 160)}`;
    const old = wrong.get(key);
    if (old === undefined) wrong.set(key, { where, text: what, times: 1, first: at, last: at });
    else { old.times += 1; old.last = at; }
  };
  /** Whether the turn in progress was begun by the owner: only then is what is said said to them. */
  let toOwner = false;

  for (const e of events as (JournalEvent & Record<string, unknown>)[]) {
    const at = Date.parse(e.ts);
    switch (e.type) {
      case 'stimulus': {
        const source = String(e.source ?? '');
        toOwner = source === 'terminal' || source.startsWith('owner');
        pulse.turns += 1;
        if (toOwner) { pulse.ownerLines += 1; heard.push({ id: e.id, at, text: text(e.text, SAID) }); }
        break;
      }
      case 'assistant': {
        const usage = record(e.usage);
        if (typeof usage.input === 'number') { pulse.requests += 1; pulse.input += usage.input; pulse.output += Number(usage.output ?? 0); pulse.cached += Number(usage.cached ?? 0); }
        const words = typeof e.text === 'string' ? e.text.trim() : '';
        if (toOwner && words !== '' && words !== QUIET_REPLY && !words.startsWith('[round limit') && !words.startsWith('[teneral:')) said.push({ id: e.id, at, text: text(words, SAID), cut: words.length > SAID });
        break;
      }
      case 'generation.promoted': pulse.generations += 1; shipped.push({ at, kind: 'became', title: 'A new generation', text: '', commit: text(e.commit, 40) }); break;
      case 'generation.rolledback': shipped.push({ at, kind: 'back', title: 'Rolled back', text: text(e.reason ?? e.why), commit: text(e.commit ?? e.from, 40) }); fail('generation', `rolled back: ${text(e.reason ?? e.why, 200)}`, at); break;
      case 'mutation.requested': shipped.push({ at, kind: 'asked', title: 'Asked the stem to mutate', text: text(e.motive), commit: text(e.commit, 40) }); break;
      case 'mutation.rejected':
        // An old journal's wait for the owner's word, from when a mutation had one, was no refusal and no failure.
        if (e.gate === 'approval') break;
        shipped.push({ at, kind: 'refused', title: `Refused at ${text(e.gate, 40) || 'a gate'}`, text: text(e.output, 400), commit: text(e.commit, 40) }); fail(`gate ${text(e.gate, 40)}`, text(e.output, 300), at); break;
      case 'offer.published': shipped.push({ at, kind: 'offer', title: 'Offered to the species', text: text(e.branch, 200).replace(/^contrib\/[^/]+\//, ''), commit: text(e.commit, 40), ...(typeof e.url === 'string' && /^https:\/\//.test(e.url) ? { url: clean(e.url) } : {}) }); break;
      case 'note': {
        const d = record(e.data);
        switch (e.kind) {
          case 'memory.intention.v1': took.set(e.id, { id: e.id, at, text: text(d.text), origin: text(d.origin, 20), own: d.origin === 'own' || d.origin === 'idea', state: d.origin === 'ask' ? 'asks' : 'open', next: '' }); break;
          case 'memory.work.v1': {
            const t = took.get(String(d.intention)), w = record(d.work);
            if (t !== undefined && t.state !== 'done') { t.state = w.status === 'waiting' ? 'waiting' : 'open'; t.next = text(w.next, 300); }
            break;
          }
          case 'memory.intention.done.v1': {
            const t = took.get(String(d.intention));
            if (t !== undefined) t.state = 'done';
            done.push({ at, text: t?.text ?? '', how: text(d.how), evidence: text(d.evidence, 300) });
            break;
          }
          case 'memory.lesson.v1': decided.push({ at, kind: 'lesson', title: text(d.topic, 120) || 'A lesson', text: text(d.text) }); break;
          case 'skill.proposed.v1': decided.push({ at, kind: 'skill', title: `${d.op === 'fix' ? 'Mends the skill' : 'Proposes the skill'} ${text(d.id, 80)}`, text: text(d.what) }); break;
          case 'tool.review.v1': decided.push({ at, kind: 'tool', title: `${text(d.decision, 20) || 'reviewed'}: the tool ${text(d.name, 60)}`, text: text(d.reason) }); break;
          case 'memory.fact.v1': decided.push({ at, kind: 'fact', title: 'Set down as known', text: text(d.text) }); break;
          case 'agenda.self.v1': decided.push({ at, kind: 'review', title: d.what === 'outward' ? 'Looked outward' : 'Looked at itself', text: '' }); break;
          case 'turn.failed': pulse.failures += 1; fail('turn', text(d.message, 300), at); break;
          case 'body.trouble.v1': if (d.where !== 'turn failed') fail(text(d.where, 60), text(d.text, 300), at); break;
          case 'body.job.v1': if (d.state === 'stopped' && (d.reason === 'process-exit' || d.reason === 'generation-exit')) fail('job', `stopped under it: ${text(d.name, 80)}`, at); break;
          case 'body.subagent.v1': {
            const name = text(d.name, 80);
            const old = workers.get(name);
            const row = old ?? { name, at, who: typeof d.who === 'string' ? clean(d.who) : d.reader === true ? 'reader' : 'own', task: text(d.task, 300), state: '', outcome: '' };
            row.state = text(d.state, 20); row.outcome = text(d.outcome, 40);
            workers.set(name, row);
            if (d.outcome === 'failed' || d.outcome === 'cut_off') fail('worker', `${name}: ${row.outcome.replace('_', ' ')}`, at);
            break;
          }
          case 'memory.exam.result.v1': {
            const share = (x: unknown): number | null => { const r = record(x); return typeof r.questions === 'number' && r.questions > 0 && typeof r.passed === 'number' ? r.passed / r.questions : null; };
            exam = { at, recall: share(d.recall), held: share(d.held) };
            break;
          }
        }
        break;
      }
    }
  }
  // Use the journal fold for revision validation, rather than trusting a withdrawal note.
  if (events.some(e => e.type === 'note' && e.kind === REMINDER_WITHDRAWN_KIND)) {
    for (const i of known(events).intentions) {
      const item = took.get(i.id);
      if (item && i.reminderWithdrawal) item.state = 'withdrawn';
    }
  }
  const newest = <T extends { at: number }>(list: T[]): T[] => list.sort((a, b) => b.at - a.at).slice(0, MOST);
  return {
    from: since, to: now, pulse,
    took: newest([...took.values()]), done: newest(done), decided: newest(decided), shipped: newest(shipped), said: newest(said), heard: newest(heard),
    wrong: [...wrong.values()].sort((a, b) => b.last - a.last).slice(0, MOST), workers: newest([...workers.values()]), exam,
  };
}
