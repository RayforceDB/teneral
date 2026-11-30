import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatList, generations } from '../back';
import { helpRows, takes, type Command } from '../commands';
import { formatUsage, usageReport } from '../usage';
import { journalSize, readEvents, readEventsFrom, type JournalEvent } from '../../brain/journal';
import { install, ownerCommand, publishing } from '../../species/offer';
import { readApproval } from '../../immune/approval';
import { interrupt, leaveWord, tell } from '../owner';
import { pairingCommand } from '../pairing';
import { realGithub, type GithubStep } from '../github';
import { Logins } from '../login';
import { memoryCommand } from '../memory';
import { modelCommand } from '../model';
import { configured } from '../../stem/configuration';
import { JOB_KIND, jobHistory, jobStatus, type JobRecord } from '../../body/jobs';
import * as providers from '../../brain/providers';
import { holder, readState, type Paths } from '../../stem/supervisor';
import { Follower } from '../talk';
import { EMPTY, attach, edit, insert, sent, type Edit } from './editor';
import {
  Clip, IMAGES_PER_MESSAGE, IMAGE_MAX_BYTES, NotKept, keepFitted, look, namedLikeImage, pathsIn, sizeText, whyNoClipboard, withMarkers,
  type Attachment,
} from './images';
import { KeyParser, PASTE_LIMIT, type Key } from './keys';
import { Transcript, UNBORN, isMutationTool, shortSha, stand, stateWord, inQueue, unfinished, type Alive, type Entry, type Standing } from './model';
import { Inline, Lifeline, terminal, type Term } from './screen';
import { complete, entered, offer, type Typed } from './slash';
import { clean, type Line, type Span } from './text';
import { SPIN_MS, glyphs, type Glyphs } from './theme';
import { TROUBLE_KIND, type Trouble } from '../../brain/trouble';
import { memoryApart, offersApart, surveyMemory, surveyOffers, type MemorySurvey, type OffersSurvey } from './survey';
import { beatOf, beatWords, cacheUse, contextUse, elapsed, entryRows, gap, liveRows, shortDir, status, welcome, type BarAction, type Look, type Offered } from './view';

// The talk client: `./one talk` at a terminal. The owner's lines go out through the owner channel
// (keeper/owner.ts) and everything shown is read back from the journal, exactly as the plain
// client does it, so any number of these can be attached and leaving one ends nothing else.
// Esc asks the agent, over that same channel, to stop the turn it is in. Nothing else here can stop
// the agent or change it.
//
// It does not take the screen. What is finished (the welcome panel, a line, a reply, a tool call
// with its outcome, a notice) is printed once and scrolls away into the terminal's own
// scrollback; only the live region at the bottom is redrawn (see `Inline` in screen.ts).

/** How far back the journal is read on attaching, as in the plain client. */
const HISTORY_BYTES = 256_000;
/** How much of that is shown at once: the last few things the owner said, and what came of them. */
const SHOWN_EXCHANGES = 3;
const SHOWN_ENTRIES = 40;
const TICK_MS = 125;
/** How long an interrupt sent from here may go unanswered before the client says so and lets it be sent again. */
const INTERRUPT_MS = 5000;
/** How long each tip stays in the footer. */
const TIP_MS = 20_000;
/** A pulse older than this, while no turn is owed, was left behind by a body that is gone. */
const STALE_PULSE_MS = 120_000;
/** How often the status line asks anew how the memory stands and what waits to go out. */
const MEMORY_BADGE_MS = 30_000;
/** How long what the memory's state was worked out from may stand while the journal has not grown: only the passing of time could change it then. */
const MEMORY_STALE_MS = 5 * 60_000;
/** How long something the owner said yes to is shown as on its way, when nothing says sooner that it arrived or failed. */
const IN_PROGRESS_MS = 15 * 60_000;
/** Entries still under way that the live region lays out; older ones wait unseen. */
/** One thing a menu offers: what it is called, what it does, and the command line it stands for; null for a line that only says something. */
interface MenuItem { name: string; about: string; run: string | null }
/** One of the actions under the footer, with the menu it opens. */
/** A commit as the stem and the agent name it to the owner (./one approve 202b3cf6c50e): the same letters here, so that one is found by the other. */
const SHORT = 12;
interface Action extends BarAction { items: () => MenuItem[] }
/** How many troubles a menu lists. */
const TROUBLES_LISTED = 8;
/** What a menu item that opens a trouble carries in place of a command. */
const TROUBLE = 'trouble:';
const PENDING_SHOWN = 12;
/** Someone else's words as one row of this client's own: nothing in them that a terminal would act on, and no line break. */
const oneRow = (text: string): string => clean(text).replace(/\s+/g, ' ').trim();

const HELP = [
  'Enter sends what you typed to the agent, as its owner. Alt+Enter, or Ctrl-J, starts a new line. Up and Down walk through what you sent before. Ctrl-U, Ctrl-K and Ctrl-W delete to the start of the line, to its end, and the word before the cursor.',
  '',
  'A line that begins with a slash and a word is a command. Type / and the commands are listed under the box, fewer with each letter: Up and Down (or Ctrl-P and Ctrl-N) choose one, Tab completes it, Enter runs it, or completes it when something has to follow, and Esc closes the list. The name is coloured once it is whole; one that is no command is coloured as a mistake, and Enter neither runs nor sends it. To send the agent a line that begins with a slash, begin it with two: //like this arrives as /like this. A path, such as /home/you/notes.txt, is no command and needs none of that.',
  '',
  'PageUp and PageDown, or the mouse wheel, page through the conversation above the input box and bottom actions. Those bottom rows stay fixed. Scrolling back to the newest output returns to the ordinary transcript, where selection, copy and search remain the terminal\'s own.',
  '',
  'Images: Ctrl+V attaches the image in your clipboard; dragging an image file into the terminal, or pasting its path, attaches that file; so does /image <path>. An attached image is a chip in the input box, and Backspace at the start of the line removes the last one. A message carries at most 4 images of at most 10 MB each (PNG, JPEG, GIF, WebP). They are kept in memory/images/. The agent sees them once its own body knows how; until then it sees one line of text naming each file.',
  '',
  ...helpRows('screen'),
  '',
  'Esc, or /stop, interrupts the agent in the middle of a turn: the request to the model is cancelled, a command that is running is killed with everything it started, and the agent waits for what you say next. It is told that you interrupted it. When it is doing nothing, Esc does nothing. A mutation the stem is already checking is not stopped by it. While commands are listed under the box, Esc closes the list and interrupts nothing; press it again for the agent.',
  '',
  '/approve is your word to the stem, not to the agent. The agent may change anything, its stem included; what it changes in its own body it mutates into by itself, and a mutation that changes anything else waits for you. With TENERAL_APPROVAL=ask, the default, the stem lets none through until you have approved a commit that holds the same outside the body. The agent asks you; /approve answers for the commit it asked about, /approve <commit> for another, and tells the agent to ask for its mutation again. A new stem that cannot bring the agent to ready is put back by the launcher. /approve <commit> with a commit that /offers lists lets that one go out to the species instead.',
  '',
  'Leaving ends this client only. Nothing else here stops the agent or changes it.',
  '',
  'A line you send stands over the input box, faint, until the agent has read it. While the agent is in the middle of a step this client keeps the line and sends it when the step ends: the footer says how many are queued, and Up in an empty box takes the last one back into the box, to change it, or to drop it by clearing the box. Leaving sends what is queued. "on its way": sent, and not taken by the agent yet; when nobody is running, it waits for the next start. "sent, not read yet": the agent has it and reads it with its next step. Once read, the line moves up into the conversation and stands there on a ground of its own.',
  '',
  'While the agent is doing something, the line over the input box says what: waking (its first start, before its first words), thinking, running <tool>, mutating (it proposed a change to its own body and the stem is checking it), starting (between two runs). At other times it is resting, not running, or waiting for you: its last finished reply ended with a question mark and nothing has arrived since. While it is thinking, the same line says what the model itself is doing, as the agent reports it: waiting for its first word and for how long, reasoning or writing, with the last words that arrived, and how long nothing new has come when that is long. A line that keeps changing is thought; a body from before this says nothing there. While nothing is asked of it, the agent may be remembering: forming a memory of an episode that is over, which the same line then says.',
];

/**
 * What the part of the journal before `upTo` says of the things that outlive any window onto it:
 * the generations it names, and whether this individual has ever spoken. Read in pieces; only
 * lines that can matter are parsed.
 */
export function lineage(path: string, upTo: number): Pick<Standing, 'spoke' | 'known' | 'current'> {
  let s = UNBORN;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return s;
  }
  try {
    const chunk = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    for (let offset = 0; offset < upTo;) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, upTo - offset), offset);
      if (n === 0) break;
      offset += n;
      const data = Buffer.concat([rest, chunk.subarray(0, n)]);
      const end = data.lastIndexOf(0x0a);
      rest = Buffer.from(data.subarray(end + 1));
      for (const line of data.toString('utf8', 0, end + 1).split('\n')) {
        if (!line.includes('"generation.') && (s.spoke || !line.includes('"assistant"'))) continue;
        try {
          const e = JSON.parse(line) as JournalEvent;
          if (typeof e?.type === 'string' && (e.type.startsWith('generation.') || e.type === 'assistant')) s = stand(s, e);
        } catch { /* a torn line */ }
      }
    }
  } catch { /* what was read so far stands */ } finally {
    closeSync(fd);
  }
  return { spoke: s.spoke, known: s.known, current: s.current };
}

const tidyName = (raw: string | undefined): string | null => {
  const name = (raw ?? '').replace(/[*_`#[\]]/g, '').replace(/\s+/g, ' ').replace(/[.,;:!]+$/, '').trim();
  return name !== '' && [...name].length <= 32 ? name : null;
};
const nameLine = (text: string): string | null => tidyName(/^[ \t]*(?:[-*+][ \t]+)?[*_]{0,2}(?:my[ \t]+)?(?:name|имя)[*_]{0,2}[ \t]*[:：—–-][ \t]*(.+)$/imu.exec(text)?.[1]);
/** A first-level heading is taken for a name only when it could be one: a word or two, and not the page's own title. */
const nameHeading = (text: string): string | null => {
  const heading = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(text);
  if (!heading || /^(soul(\.md)?|identity|who i am|about me|me|notes?|душа|кто я)$/iu.test(heading[1]!.trim())) return null;
  const name = tidyName(heading[1]);
  return name !== null && name.split(' ').length <= 2 ? name : null;
};

/**
 * The individual's own name, from one file of its soul: a line `name: ...` (or `имя: ...`), else
 * the first first-level heading unless that is only the page's title. Null when neither gives a
 * short name.
 */
export function soulName(text: string): string | null {
  const t = clean(text);
  return /^[ \t]*(?:[-*+][ \t]+)?[*_]{0,2}(?:my[ \t]+)?(?:name|имя)[*_]{0,2}[ \t]*[:：—–-]/imu.test(t) ? nameLine(t) : nameHeading(t);
}

/**
 * The name the soul gives, whatever its files are called: every `.md` file there is looked at,
 * `SOUL.md` and `identity.md` first. A `name:` line in any of them wins over a heading in any.
 */
export function soulNameIn(texts: string[]): string | null {
  const cleaned = texts.map(clean);
  for (const text of cleaned) {
    const name = nameLine(text);
    if (name !== null) return name;
  }
  for (const text of cleaned) {
    const name = nameHeading(text);
    if (name !== null) return name;
  }
  return null;
}

/** The soul's `.md` files, the likeliest to name the individual first, with the newest change among them. */
function soulFiles(dir: string): { files: string[]; stamp: string } {
  try {
    const rank = (name: string): number => (/^soul\.md$/i.test(name) ? 0 : /^identity\.md$/i.test(name) ? 1 : 2);
    const names = readdirSync(dir).filter((name) => /\.md$/i.test(name)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, 24);
    const files = names.map((name) => join(dir, name));
    return { files, stamp: files.map((file) => `${file}:${statSync(file).mtimeMs}`).join('|') };
  } catch {
    return { files: [], stamp: '' };
  }
}

const ordinal = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** How long ago, in the one unit that matters. */
export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / 60 / 24)} days ago`;
}

/** A value from `.env`, for the few settings worth showing where the environment does not have them. Never a secret. */
function envLine(root: string, key: 'TENERAL_MODEL' | 'TENERAL_PROVIDER' | 'TENERAL_HEARTBEAT_MINUTES'): string | undefined {
  try {
    return new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(join(root, '.env'), 'utf8'))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

export interface TalkScreenOptions {
  term: Term;
  paths: Paths;
  env: Record<string, string | undefined>;
  /** Said once, on attaching: for instance whose plan the agent's requests use. */
  banner?: string | null;
  /** Said with it, when the species has other cage files than this install (species/species.ts). */
  cage?: string | null;
  now?: () => number;
  /** Whether the stem and the body are there. Default: what the lock and the child record under `.teneral/` say. */
  alive?: () => Alive;
  /** How often the terminal is asked whether it is still there. Default 15 s. */
  lifelineMs?: number;
  /** GitHub and gh, for `/login`. Default: the real ones. */
  github?: GithubStep;
  /**
   * How the status line learns what only the whole journal and git can tell (keeper/tui/survey.ts).
   * Default: worked out here, at once, which is for a test and a small journal. The client at a
   * terminal gives the ones that work it out in a program of their own, so that no key waits for
   * a journal to be read; an answer that comes later is painted when it comes.
   */
  survey?: {
    memory: (journal: string, now: number) => MemorySurvey | Promise<MemorySurvey>;
    offers: (root: string, env: Record<string, string | undefined>) => OffersSurvey | Promise<OffersSurvey>;
  };
}

/** Something asked of the helper on the owner's machine, and what to do with the answer. */
interface Ask {
  n: number | null;
  /** `key`: Ctrl+V. `paste`: a path was pasted. `enter`: a path was the whole line sent. `command`: /image. */
  origin: 'key' | 'paste' | 'enter' | 'command';
  path: string;
  /** What was pasted or typed, to put back as text when it turns out to be no image. */
  raw: string;
}

export class TalkScreen {
  private readonly inline: Inline;
  private keys = new KeyParser();
  private readonly transcript = new Transcript();
  private readonly clip: Clip;
  private readonly now: () => number;
  private readonly alive: () => Alive;
  private readonly g: Glyphs;
  private readonly root: string;
  private follower!: Follower;
  private logins: Logins | null = null;
  private shown = new Set<string>();
  private standing: Standing = UNBORN;
  private edit: Edit = EMPTY;
  /** The last entry printed, and the id of the last one from the journal that was: everything up to it is in the scrollback. */
  private last: Entry | null = null;
  private printed = 0;
  /** Entries read from the journal on attaching and not shown: `/history` prints them. */
  private earlier: Entry[] = [];
  private tools = false;
  private name: string | null = null;
  private soulStamp = '?';
  private publishedAt = 0;
  private publishedCommit: string | null = null;
  private publishPending = false;
  private offersWaiting = 0;
  private offersUnsent = 0;
  /** The mutation that waits for the owner's approval, by the start of its commit; empty when none does. */
  private mutationWaiting = '';
  /** The commit the owner approved a little while ago that is not the running generation yet: it is on its way through the checks, and there is nothing left to approve. */
  private mutationPassing = '';
  /** When the owner last had the species' update taken: until it shows as a mutation or the species has nothing new, it is on its way. */
  private updateTakenAt = 0;
  /** Commits the species has that the lineage has not taken, as this install last heard: a mutation proposed from outside. */
  private speciesAhead = 0;
  /** The action the keys are on, while they are on the row of actions under the footer; null while they are in the input. */
  /** The jobs the agent started and left running, by name, as the journal read here records them; and those of them that run now. */
  private jobs = new Map<string, JobRecord>();
  private jobsRunning: JobRecord[] = [];
  private bar: number | null = null;
  /** The menu an action opened: what can be done there, and which of it the keys are on. */
  private menu: { title: string; items: MenuItem[]; chosen: number } | null = null;
  private ticks = 0;
  private readonly asks: Ask[] = [];
  /** One codec pipeline at a time; helper answers still arrive in their original order. */
  private preparing: Promise<void> = Promise.resolve();
  /** Keys pressed while a line that may be a file's path is looked up: they are taken once it is known. */
  private held: Key[] | null = null;
  /** Lines typed while the agent was in the middle of a step: kept here, not sent yet, and the owner's to take back with Up. */
  private readonly queue: { message: string; typed: string; chips: Edit['chips']; entry: Entry }[] = [];
  private readonly images = new Map<string, Attachment | null>();
  /** The text the owner closed the list of commands on with Esc: it stays closed until the text is another. */
  private dismissed: string | null = null;
  /** The command chosen in the list with the arrows, and the word it was chosen for: another word starts from the top. */
  private pick = { name: '', index: 0 };
  /** What the last frame was made from, to tell whether another is due. */
  private painted = '';
  private dirty = true;
  private stops: (() => void)[] = [];
  private finish: ((status: number) => void) | null = null;
  private escape: ReturnType<typeof setTimeout> | undefined;
  /** When an interrupt was sent from here that the journal has not answered yet, by this client's clock; null otherwise. */
  private interrupting: number | null = null;
  private readonly lifeline: Lifeline;
  closed = false;

  constructor(private readonly o: TalkScreenOptions) {
    this.inline = new Inline(o.term);
    this.g = glyphs(o.term.caps.utf8, /^(1|true|yes|on)$/i.test(o.env.TENERAL_POWERLINE ?? ''));
    // A terminal that went away without a word: the client ends, as if the owner had left.
    this.lifeline = new Lifeline(o.term, () => this.close(0), o.lifelineMs);
    this.now = o.now ?? Date.now;
    this.keys = new KeyParser(this.now);
    const p = o.paths;
    this.root = dirname(dirname(p.journal));
    const id = o.env.TENERAL_CLIP ?? '';
    this.clip = new Clip(/^[A-Za-z0-9_-]{1,64}$/.test(id) ? join(p.owner, '.clip', id) : null, this.now);
    this.alive = o.alive ?? (() => {
      try {
        return { supervisor: holder(p.lock) !== null, body: existsSync(p.child) };
      } catch {
        return { supervisor: false, body: false };
      }
    });
  }

  private get who(): string {
    return this.name ?? 'the agent';
  }

  private get look(): Look {
    return { g: this.g, tools: this.tools, image: (path) => this.image(path) };
  }

  /** What a kept image is; looked at once. */
  private image(path: string): Attachment | null {
    if (!this.images.has(path)) {
      if (this.images.size > 500) this.images.clear();
      this.images.set(path, look(this.root, path));
    }
    return this.images.get(path) ?? null;
  }

  /** Print the welcome panel, where things stand and the recent history, then keep the live region under it. */
  open(): void {
    const { journal } = this.o.paths;
    const size = journalSize(journal);
    const from = Math.max(0, size - HISTORY_BYTES);
    let before: JournalEvent[] = [];
    try {
      before = readEventsFrom(journal, from);
    } catch { /* a journal that cannot be read has no history to show */ }
    if (from > 0) {
      this.standing = { ...UNBORN, ...lineage(journal, from) };
      this.transcript.truncated = true;
    }
    for (const e of before) this.take(e, false);
    // That read may have gone past `size`, where the follower starts.
    this.shown = new Set(before.map((e) => e.id));
    this.follower = new Follower(journal, size);
    if (this.standing.current === null) {
      try {
        const current = readState(this.o.paths).current;
        this.standing = { ...this.standing, current, known: this.standing.known.includes(current) ? this.standing.known : [...this.standing.known, current] };
      } catch { /* never started here */ }
    }
    const entries = this.transcript.entries;
    this.edit = entries.reduce((e, entry) => (entry.kind === 'owner' && entry.text !== '' ? sent(e, entry.text) : e), EMPTY);
    this.readName();

    // The last few things the owner said and what came of them; the rest stays in the journal.
    let start = entries.length;
    for (let said = 0; start > 0 && entries.length - start < SHOWN_ENTRIES && said < SHOWN_EXCHANGES;) {
      start -= 1;
      if (entries[start]!.kind === 'owner') said += 1;
    }
    this.earlier = entries.slice(0, start);
    this.printed = start > 0 ? entries[start - 1]!.id : 0;

    this.inline.start();
    const max = this.inline.width;
    this.inline.print(welcome({ name: this.name, facts: this.facts() }, max, this.g));
    // Where things stand, on its own; then what else is worth knowing, together.
    this.statusLines(max).forEach((rows, i) => this.inline.print(i < 2 ? [[], ...rows] : rows));
    if (entries.length === 0) this.inline.print([[], [{ text: '  Nothing has been said yet.', style: { fg: 'dim' } }]]);
    this.stops.push(
      this.o.term.listen((text) => this.input(text), () => this.close(0)),
      this.o.term.onResize(() => {
        this.inline.invalidate();
        this.dirty = true;
        this.paint();
      }),
    );
    this.tick();
  }

  /** Until the owner leaves. Returns the exit status. */
  run(): Promise<number> {
    this.open();
    const timer = setInterval(() => this.tick(), TICK_MS);
    this.lifeline.start();
    this.stops.push(() => clearInterval(timer), () => this.lifeline.stop(), () => this.logins?.close());
    return new Promise<number>((resolve) => {
      if (this.closed) resolve(0);
      else this.finish = resolve;
    });
  }

  /** Take the live region away and give the terminal back: the conversation stays in its scrollback. Safe to call twice, and from a signal handler. */
  close(status = 0): void {
    if (this.closed) return;
    // Nothing typed for the agent is lost by leaving.
    this.sendQueued();
    this.closed = true;
    clearTimeout(this.escape);
    for (const stop of this.stops) stop();
    this.inline.print([[], [{ text: `  You left. ${this.who === 'the agent' ? 'The agent' : this.who} goes on; ./one talk attaches again.`, style: { fg: 'dim' } }]]);
    this.inline.stop();
    this.finish?.(status);
  }

  // --- what there is to say on attaching ---

  private facts(): [string, string][] {
    const { paths: p, env } = this.o;
    const s = this.standing;
    const sep = ` ${this.g.sep} `;
    const facts: [string, string][] = [['Directory', clean(env.TENERAL_HOST_DIR || p.root)]];
    let id = '';
    try {
      id = clean(readFileSync(join(p.root, '.teneral', 'id'), 'utf8')).trim().slice(0, 8);
    } catch { /* never started here */ }
    if (id !== '') facts.push(['Individual', id]);
    const at = s.current === null ? 0 : s.known.indexOf(s.current) + 1;
    if (s.current !== null) {
      const lived = s.known.length;
      facts.push(['Generation', [...(at > 0 ? [ordinal(at)] : []), shortSha(s.current), ...(lived > 0 ? [`has lived in ${lived}`] : [])].join(sep)]);
    }
    const model = clean(env.TENERAL_MODEL ?? '').slice(0, 60);
    const provider = providers.providerFor(env.TENERAL_PROVIDER).name.replace(/\s*\(.*\)$/, '').replace(/^Another /, '');
    facts.push(['Model', model === '' ? `not set${sep}${provider}` : `${model}${sep}${provider}`]);
    facts.push(['Version', providers.userAgent().replace('/', ' ')]);
    const born = this.born();
    if (born !== null) facts.push(['Born', `${new Date(born).toISOString().slice(0, 16).replace('T', ' ')} UTC${sep}${ago(this.now() - born)}`]);
    const minutes = Number(env.TENERAL_HEARTBEAT_MINUTES ?? '30');
    const clock = minutes > 0 ? `clock every ${minutes} min` : minutes === 0 ? 'clock off' : null;
    facts.push(['Sensors', [...(clock ? [clock] : []), 'inbox', 'your terminal'].join(sep)]);
    try {
      const peers = Object.keys(JSON.parse(readFileSync(p.peers, 'utf8')) as Record<string, unknown>).map((name) => clean(name).slice(0, 24)).filter((name) => name !== '');
      if (peers.length > 0) facts.push(['Peers', `${peers.slice(0, 6).join(', ')}${peers.length > 6 ? ` and ${peers.length - 6} more` : ''}`]);
    } catch { /* no peers */ }
    return facts;
  }

  /** When the first event was journaled, in ms; null for a journal without one. */
  private born(): number | null {
    try {
      const fd = openSync(this.o.paths.journal, 'r');
      try {
        const head = Buffer.alloc(4096);
        const n = readSync(fd, head, 0, head.length, 0);
        const at = Date.parse(/"ts":"([^"]+)"/.exec(head.toString('utf8', 0, n).split('\n')[0] ?? '')?.[1] ?? '');
        return Number.isNaN(at) ? null : at;
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  private statusLines(max: number): Line[][] {
    const g = this.g;
    const lines: Line[][] = [];
    const word = stateWord(this.standing, this.alive());
    const name: Span = { text: this.who === 'the agent' ? 'The agent' : this.who, style: { fg: 'brand', bold: true } };
    if (word === 'not running') {
      lines.push(status([{ text: 'Nobody is running here.', style: { fg: 'warn', bold: true } }], ['./one up starts the agent. What you send now waits for it.'], max, g, { fg: 'warn' }));
    } else {
      lines.push(status([name, { text: ' is awake', style: { bold: true } }, { text: ` ${g.sep} ${word}`, style: { fg: 'dim' } }], [`Leaving this client stops nothing: ${this.who} goes on.`], max, g));
    }
    if (this.o.banner) {
      // The address stands out, and in one piece, so that it can be opened or copied.
      const parts = clean(this.o.banner).split(/(https?:\/\/\S+)/);
      lines.push(status(parts.filter((part) => part !== '').map((text): Span => (/^https?:\/\//.test(text) ? { text, style: { underline: true } } : { text })), [], max, g));
    }
    if (this.o.cage) lines.push(status([{ text: clean(this.o.cage), style: { fg: 'warn' } }], [], max, g, { fg: 'warn' }));
    const tool = this.clip.tool();
    const images = !this.clip.there ? 'Images: /image <path> attaches a file this client can read. The clipboard and files of your machine need ./one talk.'
      : tool === null || tool.startsWith('none') ? `Images: drag a file in, or /image <path>. Ctrl+V needs ${tool === 'none wayland' ? 'wl-clipboard' : tool === 'none x11' ? 'xclip' : 'a display'} on your machine.`
        : 'Images: Ctrl+V attaches the clipboard\'s image; drag a file in, or /image <path>.';
    lines.push(status([{ text: images, style: { fg: 'dim' } }], [], max, g, { fg: 'faint' }));
    if (this.earlier.length > 0 || this.transcript.truncated) {
      const what = this.earlier.length > 0 ? 'Showing the last of the conversation. /history prints what came before; ' : 'Earlier conversation is not shown: ';
      lines.push(status([{ text: `${what}memory/journal.jsonl has all of it.`, style: { fg: 'dim' } }], [], max, g, { fg: 'faint' }));
    }
    return lines;
  }

  // --- the journal ---

  private take(e: JournalEvent, live: boolean): void {
    this.transcript.add(e, this.standing, live);
    if (e.type === 'note' && e.kind === JOB_KIND) {
      for (const [name, job] of jobHistory([e])) this.jobs.set(name, job);
      this.readJobs();
    }
    try {
      this.standing = stand(this.standing, e);
    } catch { /* an event of a shape nobody foresaw changes nothing */ }
    // Something failed in the agent's own working just now: the footer says so at once, not at its next reading of the journal.
    if (live && e.type === 'note' && e.kind === TROUBLE_KIND) { this.memory.read = 0; this.dirty = true; }
    // A step ended: what was kept goes out now, and the agent reads it with its next one.
    // A result a script was given ends no step: the script goes on.
    if (live && ['assistant', 'tool.result', 'turn.interrupted', 'generation.ready'].includes(e.type) && typeof (e as { within?: unknown }).within !== 'string') this.sendQueued();
  }

  /** Whether a line typed now is kept here rather than sent: the agent is in the middle of a step, and would not read it before the next anyway. */
  private holding(): boolean {
    const alive = this.alive();
    return alive.supervisor && alive.body && this.standing.turn.busy && this.standing.mutation === null;
  }

  /**
   * How the agent's memory stands, for the status line: when that was last asked (`read`; 0 asks
   * again at once), and when and from how long a journal it was last worked out. The whole journal
   * is read for it, so not often, not while the journal is what it was, and not by this program
   * where it can be helped (`survey`).
   */
  private memory: { read: number; made: number; size: number; badge: string; waits: string } = { read: 0, made: 0, size: -1, badge: '', waits: '' };
  /** What failed in the agent's own working in the last day (brain/trouble.ts), read with the memory's badge; and the newest of it the owner has looked at. */
  private troubled: Trouble[] = [];
  private troubleSeen = '';
  /** A survey asked of another program that has not answered yet: none is asked beside it. */
  private readonly surveying = { memory: false, offers: false };

  /** The memory's segments of the status line: how it stands, and how much the agent holds that waits for the owner's word. */
  private memoryBadges(now: number): [string, string] {
    const m = this.memory;
    if (this.surveying.memory || (m.read !== 0 && now - m.read < MEMORY_BADGE_MS && now >= m.read)) return [m.badge, m.waits];
    const { journal } = this.o.paths;
    let size = -1;
    try { size = journalSize(journal); } catch { /* no journal */ }
    // Nothing was written since: what was worked out stands, for a while. Only time could have changed it.
    if (m.read !== 0 && size === m.size && now >= m.made && now - m.made < MEMORY_STALE_MS) {
      m.read = now;
      return [m.badge, m.waits];
    }
    const took = (found: MemorySurvey | null, at: number): void => {
      if (found !== null) this.troubled = found.troubled;
      // A journal that cannot be read says nothing of the memory.
      this.memory = { read: at, made: at, size, badge: found?.badge ?? '', waits: found?.waits ?? '' };
    };
    let asked: MemorySurvey | Promise<MemorySurvey>;
    try {
      asked = (this.o.survey?.memory ?? surveyMemory)(journal, now);
    } catch {
      took(null, now);
      return ['', ''];
    }
    if (!(asked instanceof Promise)) {
      took(asked, now);
      return [asked.badge, asked.waits];
    }
    this.surveying.memory = true;
    // A trouble journaled while the answer was on its way asks again (`read` is set to 0 for it), and the answer does not undo that.
    m.read = now;
    void asked.then((found) => found, () => null).then((found) => {
      this.surveying.memory = false;
      if (this.closed) return;
      const again = this.memory.read === 0;
      took(found, this.now());
      if (again) this.memory.read = 0;
      this.dirty = true;
      this.paint();
    });
    return [m.badge, m.waits];
  }

  /** What only git can tell of the lineage and its offers, as it was last told. */
  private offers(found: OffersSurvey | null): void {
    this.publishedCommit = found?.commit ?? null;
    this.publishPending = found?.pending ?? false;
    this.offersWaiting = found?.waiting ?? 0;
    this.offersUnsent = found?.unsent ?? 0;
    this.speciesAhead = found?.ahead ?? 0;
  }

  /** The owner had the species' update taken: that is over once it shows as a mutation, the species has nothing new, or long enough has passed. */
  private updateOver(now: number): void {
    if (this.mutationWaiting !== '' || this.mutationPassing !== '' || this.speciesAhead === 0 || now - this.updateTakenAt >= IN_PROGRESS_MS) this.updateTakenAt = 0;
  }

  /** The pulse file as it was last read, and when: it is looked at a few times a second at most. */
  private pulse: { read: number; words: string } = { read: 0, words: '' };

  /** What the brain is doing with the model right now, in words; empty when it says nothing (brain/pulse.ts). */
  private beat(now: number, fresh = false): string {
    if (now - this.pulse.read < 300 && now >= this.pulse.read) return this.pulse.words;
    let words = '';
    try {
      const b = beatOf(readFileSync(this.o.paths.pulse, 'utf8'));
      // A pulse left behind by a body that died is no sign of anything going on now.
      if (b !== null && !(fresh && now - b.at > STALE_PULSE_MS)) words = clean(beatWords(b, now, this.g.ellipsis));
    } catch { /* no request is under way, or this body has no pulse */ }
    this.pulse = { read: now, words };
    return words;
  }

  /** Ctrl-R, or /reasoning: what the model thought since the owner's last line, in full; where it thought nothing since, the last time it did. */
  private reasoning(): void {
    const entries = this.transcript.entries;
    const from = entries.findLastIndex((e) => e.kind === 'owner' && !inQueue(e));
    let thoughts = entries.slice(from + 1).filter((e) => e.kind === 'reasoning');
    if (thoughts.length === 0) thoughts = entries.filter((e) => e.kind === 'reasoning').slice(-1);
    if (thoughts.length === 0) return this.sayOnce('There is no reasoning to show: the body journals none, or the model gave none.');
    this.page(thoughts.length === 1 ? 'what it thought' : `what it thought, in ${thoughts.length} stretches`, thoughts.flatMap((e, i) => [...(i > 0 ? [''] : []), ...(e as { text: string }).text.split('\n')]));
  }

  /** The owner just changed what waits for them: what the actions say of it is read again at once, not at its usual interval, so that nothing already answered is offered a second time. */
  private restate(): void {
    this.publishedAt = 0;
    this.menu = null;
    this.dirty = true;
  }

  /** Send every line that was kept, in the order it was typed. */
  private sendQueued(): void {
    for (const line of this.queue.splice(0)) {
      this.transcript.drop(line.entry);
      try {
        tell(this.o.paths.owner, line.message);
        this.transcript.say(line.message);
      } catch (err) {
        this.say(`That line could not be sent: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.dirty = true;
    }
  }

  /** Up in an empty box: the last line that was kept comes back into it, with its images, to be changed or dropped. */
  private takeBack(): void {
    const line = this.queue.pop()!;
    this.transcript.drop(line.entry);
    this.edit = { ...this.edit, text: line.typed, cursor: line.typed.length, chips: line.chips, at: null };
  }

  /** Wait for codec work already accepted from the helper; used by deterministic terminal tests. */
  async imagesReady(): Promise<void> {
    await this.preparing;
  }

  /** Look at the journal, the helper's answers and the soul once, print what is finished, and paint if the live region shows differently. */
  tick(): void {
    if (this.closed) return;
    this.ticks += 1;
    for (const e of this.follower.poll()) {
      if (this.shown.has(e.id)) continue;
      this.take(e, true);
      if (e.type === 'turn.interrupted') this.interrupting = null;
      this.dirty = true;
    }
    if (this.queue.length > 0 && !this.holding()) this.sendQueued();
    this.interrupted();
    this.answers();
    // Something written did not reach the terminal while it took nothing: the live region is drawn whole, onto whatever is there now.
    if (this.o.term.lost?.()) { this.inline.invalidate(); this.dirty = true; }
    if (this.ticks % 8 === 1) this.readName();
    if (this.ticks % 8 === 1) this.readModel();
    if (this.ticks % 8 === 1) this.readJobs();
    this.paint();
  }

  /** Which of the agent's jobs run now: asked of the system, since a job ends without a word in the journal until the body notices. */
  private readJobs(): void {
    let running: JobRecord[] = [];
    try { running = [...this.jobs.values()].filter((job) => job.state === 'running' && jobStatus(job) === 'running'); } catch { /* nothing to show */ }
    if (running.map((job) => job.name).join('\n') !== this.jobsRunning.map((job) => job.name).join('\n')) this.dirty = true;
    this.jobsRunning = running;
  }

  /** The model and its provider as `.env` has them now: the owner may change them while this client is up (`/model`, `./one setup`). */
  private readModel(): void {
    const now = configured(this.o.paths.root);
    if (now === null) return;
    for (const key of ['TENERAL_MODEL', 'TENERAL_PROVIDER'] as const) {
      if (this.o.env[key] === now[key]) continue;
      if (now[key] === undefined) delete this.o.env[key];
      else this.o.env[key] = now[key];
      this.dirty = true;
    }
  }

  private readName(): void {
    const { files, stamp } = soulFiles(this.o.paths.soul);
    if (stamp === this.soulStamp) return;
    this.soulStamp = stamp;
    const texts: string[] = [];
    for (const file of files) {
      try {
        texts.push(readFileSync(file, 'utf8').slice(0, 20_000));
      } catch { /* a file that went away */ }
    }
    this.name = soulNameIn(texts);
    this.dirty = true;
  }

  /** Print one entry above the live region, for good. */
  private print(e: Entry): void {
    const blank = this.last === null ? 1 : gap(this.last, e);
    this.inline.print([...Array.from({ length: blank }, (): Line => []), ...entryRows(e, this.inline.width, this.look)]);
    this.last = e;
    this.dirty = true;
  }

  /** Something this client says itself: printed at once, whatever else is still under way. */
  private say(text: string): void {
    this.print({ kind: 'note', text: clean(text), id: 0, rev: 0 });
  }

  /** The same, unless it is what was said last: a key pressed again does not fill the scrollback. */
  private sayOnce(text: string): void {
    if (this.last?.kind !== 'note' || this.last.text !== text) this.say(text);
  }

  private page(title: string, text: string[], tools?: Extract<Entry, { kind: 'tool' }>[]): void {
    // Whatever a page is made from (a note's fields, a commit's first line, a stimulus's source), it is shown as text and nothing else.
    this.print({ kind: 'page', title: oneRow(title), text: text.flatMap((line) => clean(line).split('\n')), ...(tools ? { tools } : {}), id: 0, rev: 0 });
  }

  /**
   * Print every entry that will not change any more, in the journal's order, and return the rest:
   * from the first tool call still without its result on, and the owner's lines the agent has not read yet.
   */
  private settle(): Entry[] {
    const pending: Entry[] = [];
    const mine: Entry[] = [];
    let blocked = false;
    for (const e of this.transcript.entries) {
      if (inQueue(e)) {
        mine.push(e);
      } else if (e.id <= this.printed) {
        continue;
      } else if (blocked || unfinished(e)) {
        blocked = true;
        pending.push(e);
      } else {
        this.print(e);
        this.printed = e.id;
      }
    }
    return [...pending, ...mine];
  }

  // --- keys ---

  private input(text: string): void {
    clearTimeout(this.escape);
    for (const key of this.keys.feed(text)) this.key(key);
    // A lone ESC is the Escape key once nothing followed it for a moment; half a sequence is waited on longer, since nothing is lost by waiting.
    if (this.keys.pending) {
      this.escape = setTimeout(() => {
        for (const key of this.keys.flush()) this.key(key);
        this.paint();
      }, this.keys.patience);
    }
    this.paint();
  }

  /** For a caller that feeds keys itself: what is still held back counts as pressed. */
  settleKeys(): void {
    clearTimeout(this.escape);
    for (const key of this.keys.flush()) this.key(key);
    this.paint();
  }

  private key(key: Key): void {
    this.press(key);
    // A list closed with Esc stays closed until the owner's own line is another; looking through the history in between changes nothing.
    if (this.edit.at === null && this.edit.text !== this.dismissed) this.dismissed = null;
  }

  /**
   * The commands offered for what is typed, and which of them is chosen: the one the arrows last
   * moved to, else the one typed out in full, else the first. Null while there is no list: the
   * text is no command still being named (see `offer`), it is a line brought back from the
   * history, or the owner closed the list on this very text.
   */
  private offered(): { typed: Typed; matches: Command[]; chosen: number } | null {
    if (this.held !== null || this.edit.at !== null || this.edit.text === this.dismissed) return null;
    const o = offer(this.edit.text, this.edit.cursor);
    if (o === null) return null;
    const chosen = this.pick.name === o.typed.name ? Math.min(this.pick.index, o.matches.length - 1) : Math.max(0, o.matches.findIndex((c) => c.name === o.typed.name));
    return { ...o, chosen };
  }

  /**
   * The actions under the footer, each with the menu it opens. What a menu holds is made when it
   * is opened, from what stands on disk at that moment; every item is a command the owner could
   * have typed, so nothing can be done here that could not be done in words.
   */
  private actions(): Action[] {
    const waits = this.mutationWaiting;
    // What the owner already said yes to and is still on its way: shown as that, and not offered again.
    const passing = this.mutationPassing;
    const taking = this.updateTakenAt !== 0;
    const ahead = passing !== '' ? 0 : this.speciesAhead;
    return [
      {
        label: 'mutate', icon: 'mutate', tone: 'amber', hot: waits !== '' || (ahead > 0 && !taking),
        note: waits !== '' ? `approve ${waits.slice(0, SHORT)}` : passing !== '' ? `approved ${passing.slice(0, SHORT)} ${this.g.sep} in progress` : taking ? `update ${this.g.sep} in progress` : ahead > 0 ? `update ${this.g.sep} ${ahead} new` : '',
        items: () => [
          ...(waits === '' && passing === '' && ahead === 0 ? [{ name: 'nothing waits', about: 'no mutation waits for your approval, and the species has nothing new', run: null }] : []),
          ...(waits === '' ? [] : [{ name: `approve ${waits.slice(0, SHORT)}`, about: 'let the waiting mutation through; the agent is told to ask again', run: `/approve ${waits}` }]),
          ...(passing === '' ? [] : [{ name: `approved ${passing.slice(0, SHORT)}`, about: 'you said yes; it is being checked, and nothing more is needed from you', run: null }]),
          // From outside: what the species has that this lineage has not taken. From inside: what the agent asked for, above.
          ...(ahead === 0 ? [] : [
            taking ? { name: 'the update is being taken', about: 'the agent merges and tests it, then asks to mutate; what lies outside its body will wait for your approval', run: null }
              : { name: 'take the update', about: `have the agent merge the species' ${ahead} new ${ahead === 1 ? 'commit' : 'commits'}, test and ask to mutate`, run: '/update take' },
            { name: 'what it brings', about: 'the changes the species has that the agent has not taken', run: '/update' },
          ]),
          { name: 'generations', about: 'the generations this individual has lived in', run: '/generations' },
        ],
      },
      {
        label: 'publish', icon: 'publish', tone: 'brand', note: this.offersWaiting > 0 ? `${this.offersWaiting} waiting` : this.offersUnsent > 0 ? `${this.offersUnsent} unsent` : '', hot: this.offersWaiting + this.offersUnsent > 0,
        items: () => {
          let standing: ReturnType<typeof publishing> = { waits: [], approved: [], stale: [], sent: [], failed: 0 };
          try { standing = publishing(install(this.o.paths.root)); } catch { /* nothing to list */ }
          const row = (verb: string, r: { commit: string; branch?: string; title: string }): MenuItem => ({ name: `${verb} ${r.commit.slice(0, SHORT)}`, about: `${r.branch ?? ''}: ${r.title}`, run: `/publish ${r.commit.slice(0, 12)}` });
          return [
            ...standing.waits.map((r) => row('let go', r)), ...standing.approved.map((r) => row('send again', r)),
            ...(standing.waits.length + standing.approved.length === 0 ? [{ name: 'nothing waits', about: 'no offer waits for you, and none you approved is unsent', run: null }] : []),
            { name: 'what each holds', about: 'every waiting offer, file by file', run: '/offers' },
            { name: 'how it works', about: 'how the agent\'s work goes out, and where everything stands', run: '/publish' },
          ];
        },
      },
      { label: 'memory', icon: 'memory', tone: 'accent', note: '', hot: false, items: () => [{ name: 'memory', about: 'the agent\'s memory, and your hand on it', run: '/memory' }, { name: 'usage', about: 'what the requests to the model cost', run: '/usage' }] },
      {
        label: 'more', icon: 'more', tone: 'deep', note: '', hot: false,
        items: () => [
          { name: 'history', about: 'the earlier conversation that was read from the journal', run: '/history' },
          { name: 'tools', about: 'show or hide what each tool call returned', run: '/tools' },
          { name: 'heart', about: 'give the agenda one pulse now', run: '/heart' },
          { name: 'model', about: 'the model the agent thinks with, and how to change it', run: '/model' },
          { name: 'help', about: 'the keys and commands', run: '/help' },
        ],
      },
      // Only when something failed in the agent's own working in the last day: each trouble, to be read in full.
      ...((): Action[] => {
        const all = this.troubled;
        if (all.length === 0) return [];
        const fresh = all.filter((t) => t.last > this.troubleSeen).length;
        return [{
          label: 'trouble', icon: 'trouble', tone: 'amber', hot: fresh > 0, note: fresh > 0 ? `${fresh} new` : `${all.length} in a day`,
          items: (): MenuItem[] => [
            ...all.slice(0, TROUBLES_LISTED).map((t, i) => ({ name: `${t.where}${t.times > 1 ? ` ×${t.times}` : ''}`, about: `${t.last.slice(11, 16)} UTC  ${t.text.split('\n')[0]!.slice(0, 160)}`, run: `${TROUBLE} ${i + 1}` })),
            { name: 'all of them', about: `the ${all.length} in the last day, each in full`, run: TROUBLE },
          ],
        }];
      })(),
      // Only while something runs: what the agent started and left, a command in the background or a subagent, so that "the tests are running" can be seen here.
      ...((): Action[] => {
        const subagents = this.standing.subagents;
        const running = this.jobsRunning.length + subagents.length;
        if (running === 0) return [];
        return [{
          label: 'jobs', icon: 'jobs', tone: 'accent', note: `${running} running`, hot: true,
          items: (): MenuItem[] => [
            ...subagents.map((a) => ({ name: `subagent ${a.name}`, about: a.task, run: null })),
            ...this.jobsRunning.map((job) => ({ name: job.name, about: job.command.replace(/\s+/g, ' '), run: null })),
            { name: 'when one ends', about: 'the agent is woken and told, as soon as no turn is running', run: null },
          ],
        }];
      })(),
    ];
  }

  /** Pages what failed in the agent's own working in the last day: all of it, or the one numbered. */
  private trouble(arg: string): void {
    const all = this.troubled;
    if (all.length === 0) return this.say('Nothing failed in the agent\'s own working in the last day.');
    const one = /^\d+$/.test(arg.trim()) ? all[Number(arg.trim()) - 1] : undefined;
    if (arg.trim() !== '' && one === undefined) return this.say(`There are ${all.length} of them.`);
    // Looked at: what the action says is new is what came after this.
    this.troubleSeen = all[0]!.last;
    const told = (t: Trouble): string[] => [
      `${t.where}: ${t.times === 1 ? `once, ${t.last.slice(0, 16).replace('T', ' ')} UTC` : `${t.times} times, from ${t.first.slice(0, 16).replace('T', ' ')} to ${t.last.slice(0, 16).replace('T', ' ')} UTC`}`,
      ...t.text.split('\n').map((line) => `    ${line}`),
    ];
    return this.page(one !== undefined ? `trouble: ${one.where}` : `what failed in the last day (${all.length})`, (one !== undefined ? [one] : all).flatMap((t, i) => [...(i > 0 ? [''] : []), ...told(t)]));
  }

  /** Runs a menu's item as the command line it stands for. */
  private choose(item: MenuItem): void {
    this.menu = null;
    this.bar = null;
    if (item.run === null) return;
    // What failed is opened from its action alone: it is not a command to type, and stands in no list of them.
    if (item.run.startsWith(TROUBLE)) return this.trouble(item.run.slice(TROUBLE.length).trim());
    const line = entered(item.run);
    if (line.kind === 'command') this.command(line.command.name, line.arg);
  }

  private press(key: Key): void {
    if (this.closed) return;
    if (key.kind === 'alive') return this.lifeline.heard();
    this.dirty = true;
    const ctrl = (name: string): boolean => key.kind === 'key' && key.ctrl === true && key.name === name;
    if (key.kind === 'wheel') {
      this.inline.page(key.delta, true);
      return;
    }
    if (key.kind === 'key' && !key.ctrl && !key.alt && (key.name === 'pageup' || key.name === 'pagedown')) {
      this.inline.page(key.name === 'pageup' ? -1 : 1);
      return;
    }
    if (ctrl('c')) return this.close(0);
    if (key.kind === 'text' || key.kind === 'paste') this.inline.follow();
    // Half a paste must not pass for the whole of it: a log sent short would be read as all there was.
    if (key.kind === 'paste' && key.cut !== undefined) this.say(`That paste was longer than ${PASTE_LIMIT.toLocaleString('en-US')} characters: the first ${PASTE_LIMIT.toLocaleString('en-US')} were taken and the last ${key.cut.toLocaleString('en-US')} dropped. For more than that, put it in a file and name the file.`);
    const plain = key.kind === 'key' && !key.ctrl && !key.alt && !key.shift;
    if (this.menu !== null && key.kind === 'key') {
      // An open menu has the keys: up and down move, Enter does what is chosen, Esc or Left goes back to the row.
      const step = key.name === 'up' || ctrl('p') ? -1 : key.name === 'down' || ctrl('n') ? 1 : 0;
      if (step !== 0) { this.menu = { ...this.menu, chosen: (this.menu.chosen + step + this.menu.items.length) % this.menu.items.length }; return; }
      if (plain && key.name === 'enter') return this.choose(this.menu.items[this.menu.chosen]!);
      if (plain && (key.name === 'escape' || key.name === 'left')) { this.menu = null; return; }
      return;
    }
    if (this.bar !== null) {
      const actions = this.actions();
      if (plain && key.kind === 'key' && (key.name === 'left' || key.name === 'right')) { this.bar = (this.bar + (key.name === 'left' ? -1 : 1) + actions.length) % actions.length; return; }
      if (plain && key.kind === 'key' && (key.name === 'enter' || key.name === 'down')) {
        const action = actions[this.bar]!;
        const items = action.items();
        // The keys begin on the first thing that can be done, not on a line that only says something.
        // A menu's rows are made from what the journal and git hold: someone else's words, shown as one row of text each.
        this.menu = { title: oneRow(action.label), items: items.map((item) => ({ ...item, name: oneRow(item.name), about: oneRow(item.about) })), chosen: Math.max(0, items.findIndex((item) => item.run !== null)) };
        return;
      }
      // Esc and Up go back to the input; so does anything typed or pasted, which then goes where it always went.
      this.bar = null;
      if (plain && key.kind === 'key' && (key.name === 'escape' || key.name === 'up')) return;
    }
    const list = this.offered();
    // Down from an empty input, with nothing else for it to do, goes onto the row of actions: first onto one that holds something for the owner.
    if (plain && key.name === 'down' && list === null && this.held === null && this.edit.text === '' && this.edit.chips.length === 0 && this.edit.at === null) {
      const hot = this.actions().findIndex((a) => a.hot);
      this.bar = hot === -1 ? 0 : hot;
      return;
    }
    if (key.kind === 'key' && key.name === 'escape' && !key.ctrl && !key.alt && !key.shift) {
      // Esc belongs to what is nearest the owner's hands: an open list is closed by it, and only with none open does it reach the agent.
      if (list === null) return this.interrupt();
      this.dismissed = this.edit.text;
      return;
    }
    if (list !== null && key.kind === 'key' && !key.alt && !key.shift) {
      // While the list is open these keys are its own; at any other time they are what they were.
      const step = key.name === 'up' || ctrl('p') ? -1 : key.name === 'down' || ctrl('n') ? 1 : 0;
      if (step !== 0) {
        this.pick = { name: list.typed.name, index: (list.chosen + step + list.matches.length) % list.matches.length };
        return;
      }
      const command = list.matches[list.chosen]!;
      if (key.name === 'tab' || key.name === 'enter') {
        // Enter on a name typed out in full is that command, as it always was. On part of a name it is the chosen command at once when nothing follows one, and no more than Tab when something does or may: what follows is the owner's to type or to leave out.
        const whole = list.typed.name === command.name;
        if (key.name === 'tab' || !whole) this.edit = { ...this.edit, ...complete(this.edit.text, list.typed, command), at: null };
        if (key.name === 'enter' && (whole || takes(command) === 'none')) this.submit();
        return;
      }
    }
    if (this.held !== null) {
      this.held.push(key);
      return;
    }
    if (ctrl('d') && this.edit.text === '' && this.edit.chips.length === 0) return this.close(0);
    if (ctrl('v')) return this.fromClipboard();
    if (key.kind === 'paste' && this.pasted(key.text)) return;
    if (key.kind === 'key') {
      if (key.name === 'tab') return this.toggleTools();
      if (ctrl('l')) return this.inline.invalidate();
      if (ctrl('r')) return this.reasoning();
      if (ctrl('d')) { this.edit = edit(this.edit, { kind: 'key', name: 'delete' }) ?? this.edit; return; }
      if (key.name === 'enter' && !key.alt && !key.shift) return this.submit();
      if (key.name === 'up' && this.queue.length > 0 && this.edit.text === '' && this.edit.chips.length === 0) return this.takeBack();
    }
    const next = edit(this.edit, key);
    if (next !== null) this.edit = next;
  }

  private submit(): void {
    this.inline.follow();
    const text = this.edit.text.trim();
    // A second Enter while a file is being prepared must not discard the pending line and chips.
    if (this.held !== null) return;
    if (text === '' && this.edit.chips.length === 0) return;
    const line = entered(text);
    if (line.kind === 'command') {
      this.edit = { ...this.edit, text: '', cursor: 0, at: null };
      return this.command(line.command.name, line.arg);
    }
    // What has the shape of a command and is none is not sent as if it were words: it stays in the box, to be put right.
    if (line.kind === 'refused') return this.sayOnce(line.why);
    // A line that is a file's path and nothing else, as a terminal types it when a file is dragged in: an image is attached, anything else is sent as the words it is.
    const paths = line.text === text ? pathsIn(text) : null;
    if (paths !== null && paths.length === 1 && (this.clip.there || this.readable(paths[0]!))) {
      // A message that already carries all the images it may: nothing more is asked for. A path named like a picture stays in the box with the reason; any other is the words it is.
      const room = this.edit.chips.length + this.asks.length < IMAGES_PER_MESSAGE;
      if (room) {
        this.held = [];
        return this.bring(paths[0]!, text, 'enter');
      }
      if (namedLikeImage(paths[0]!)) return void this.full();
    }
    this.send(line.text, text);
  }

  /** Send `text` to the agent. `typed` is what the owner typed for it, where that differs: it is what Up brings back. */
  private send(text: string, typed = text): void {
    try {
      const message = withMarkers(text, this.edit.chips.map((chip) => chip.path));
      if (this.holding()) {
        this.queue.push({ message, typed, chips: this.edit.chips, entry: this.transcript.hold(message) });
      } else {
        tell(this.o.paths.owner, message);
        this.transcript.say(message);
      }
      this.edit = sent(this.edit, typed);
    } catch (err) {
      this.say(`That line could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Esc, or /stop: ask the agent to stop the turn it is in (keeper/owner.ts). Asked only when the
   * journal shows a turn under way, or a line from here is still on its way to start one, and a
   * body is there to hear it; otherwise the owner is told why nothing was done. Asked once: a
   * second press while the first is unanswered does nothing.
   */
  private interrupt(): void {
    const who = this.who === 'the agent' ? 'The agent' : this.who;
    const word = stateWord(this.standing, this.alive());
    if (!this.standing.turn.busy && !this.transcript.waiting) return this.sayOnce(`${who} is not in the middle of anything: there is nothing to interrupt.`);
    if (word === 'not running') return this.sayOnce('Nobody is running here: there is nothing to interrupt.');
    if (word === 'mutating') return this.sayOnce('The stem is checking a mutation, and that is not interrupted from here. Its answer comes when the checks end.');
    if (word === 'starting') return this.sayOnce(`${who} is between two runs: no body is there to interrupt at this moment.`);
    if (this.interrupting !== null) return;
    try {
      interrupt(this.o.paths.owner);
      this.interrupting = this.now();
    } catch (err) {
      this.say(`The interrupt could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Whether an interrupt sent from here has been answered: by the journal, by the turn ending anyway, or by nothing in time. */
  private interrupted(): void {
    if (this.interrupting === null) return;
    if (!this.standing.turn.busy && !this.transcript.waiting) {
      this.interrupting = null;
    } else if (this.now() - this.interrupting > INTERRUPT_MS) {
      this.interrupting = null;
      this.say(`${this.who === 'the agent' ? 'The agent' : this.who} has not stopped. A body from before interruptions does not hear them. Esc asks again; ./one down stops it for certain.`);
    } else return;
    this.dirty = true;
  }

  private toggleTools(): void {
    this.tools = !this.tools;
    if (!this.tools) return this.say('What tool calls return is no longer shown. Tab or /tools shows it again.');
    // What is printed stays as it is: the calls since the owner last spoke are shown once more, with what they returned.
    const entries = this.transcript.entries.filter((e) => e.id <= this.printed);
    const since = entries.findLastIndex((e) => e.kind === 'owner');
    const calls = entries.slice(since + 1).filter((e): e is Extract<Entry, { kind: 'tool' }> => e.kind === 'tool').slice(-8);
    const from = 'From now on each tool call is shown with a few rows of what it returned. Tab or /tools hides that again.';
    if (calls.length === 0) return this.say(from);
    this.page(`what the last ${calls.length === 1 ? 'tool call' : `${calls.length} tool calls`} returned`, [from, ''], calls);
  }

  private command(name: string, arg: string): void {
    switch (name) {
      case '/quit':
        return this.close(0);
      case '/help':
        return this.page('teneral talk', HELP);
      case '/tools':
        return this.toggleTools();
      case '/stop':
        return this.interrupt();
      case '/image': {
        if (arg === '') return this.say('/image <path> attaches an image file from your machine: /image ~/Pictures/plan.png');
        const paths = pathsIn(arg) ?? (arg.startsWith('/') || arg.startsWith('~/') ? [arg] : null);
        if (paths === null) return this.say(`${arg} is not a path this client can ask for: give the whole path, from / or from ~/.`);
        for (const path of paths) this.bring(path, path, 'command');
        return;
      }
      case '/plain':
        return this.page('the plain client', [
          './one talk --plain is the same conversation as plain text. With its input from a pipe, ./one talk is always plain:',
          '',
          '    echo "What are you working on?" | ./one talk',
        ]);
      case '/history': {
        if (this.earlier.length === 0) return this.say('Nothing earlier was read from the journal. memory/journal.jsonl has all of it.');
        const earlier = this.earlier;
        this.earlier = [];
        this.page('earlier, from the journal', [`The ${earlier.length} entries before what was shown when you attached.${this.transcript.truncated ? ' What is older still is in memory/journal.jsonl.' : ''}`]);
        const last = this.last;
        this.last = null;
        for (const e of earlier) if (!unfinished(e)) this.print(e);
        this.page('back to now', []);
        this.last = last ?? this.last;
        return;
      }
      case '/generations': {
        let list: string;
        try {
          const events = readEvents(this.o.paths.journal);
          const current = this.standing.current ?? readState(this.o.paths).current;
          list = formatList(generations(events, current));
        } catch (err) {
          list = `They could not be read: ${err instanceof Error ? err.message : String(err)}`;
        }
        return this.page('generations, oldest first', clean(list).split('\n'));
      }
      case '/reasoning':
        return this.reasoning();
      case '/usage': {
        let lines: string[];
        try {
          lines = formatUsage(usageReport(readEvents(this.o.paths.journal), this.now(), this.standing.current));
        } catch (err) {
          lines = [`It could not be read: ${err instanceof Error ? err.message : String(err)}`];
        }
        return this.page('what the model was asked for', lines);
      }
      case '/model': {
        // The owner's word about the model (keeper/model.ts): written to .env once tested, where the stem finds it. The agent is not told by the command itself.
        if (arg !== '' && arg !== 'list') this.say(`Testing ${clean(arg)} with two requests ${this.g.ellipsis}`);
        void modelCommand(this.o.paths.root, arg).then((lines) => {
          if (this.closed) return;
          const shown = clean(lines.join('\n')).split('\n');
          if (shown.length === 1) this.say(shown[0]!); else this.page('the model', shown);
          this.readModel();
          this.paint();
        });
        return;
      }
      case '/owner': {
        // Which chat accounts are the owner's (keeper/pairing.ts). A code goes to the body, not into the conversation.
        let lines: string[];
        try { lines = pairingCommand(this.o.paths.root, arg, () => this.now()); } catch (err) { lines = [`It could not be done: ${err instanceof Error ? err.message : String(err)}`]; }
        const shown = clean(lines.join('\n')).split('\n');
        return shown.length === 1 ? this.say(shown[0]!) : this.page('your accounts', shown);
      }
      case '/login': {
        // The agent's own accounts (keeper/login.ts). What it answers later is shown the same way, when it comes.
        const show = (lines: string[]): void => {
          const shown = clean(lines.join('\n')).split('\n');
          if (shown.length === 1) this.say(shown[0]!); else this.page('the agent\'s accounts', shown);
        };
        this.logins ??= new Logins(this.o.paths.root, this.o.github ?? realGithub(), show);
        void this.logins.command(arg).then(show, (err: unknown) => this.say(`It could not be done: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      case '/heart':
        // The body turns this owner line into one bounded pulse; it is not a second running turn, and
        // nothing is journaled for the line itself. So it is not shown as a line on its way: nothing
        // would ever say that it arrived, and Esc at rest would take it for a turn to interrupt.
        try {
          tell(this.o.paths.owner, '/heart');
          return this.sayOnce(`Asked for one pulse of the agenda. What ${this.who} does with it shows here as it happens.`);
        } catch (err) {
          return this.say(`That could not be sent: ${err instanceof Error ? err.message : String(err)}`);
        }
      case '/memory': {
        let lines: string[];
        try {
          const contextChars = Number(this.o.env.TENERAL_CONTEXT_CHARS);
          const answer = memoryCommand(readEvents(this.o.paths.journal), arg, this.now(), contextChars > 0 ? Math.floor(contextChars) : undefined);
          // The word goes to the body, which journals it between turns; this client only says what was asked.
          if (answer.word !== undefined) leaveWord(this.o.paths.owner, answer.word);
          lines = answer.lines;
        } catch (err) {
          lines = [`It could not be done: ${err instanceof Error ? err.message : String(err)}`];
        }
        const shown = clean(lines.join('\n')).split('\n');
        return shown.length <= 2 ? this.say(shown.join(' ')) : this.page('the agent\'s memory', shown);
      }
      case '/update':
      case '/publish': {
        const lines = clean((ownerCommand(this.o.paths.root, `${name} ${arg}`) ?? []).join('\n')).split('\n');
        if (name === '/update' && arg.trim() === 'take') this.updateTakenAt = this.now();
        this.restate();
        return lines.length === 1 ? this.say(lines[0]!) : this.page(name === '/update' ? 'the species' : 'publishing', lines);
      }
      case '/offers':
      case '/approve': {
        // The owner's word to the stem (immune/approval.ts) or about what goes out (species/offer.ts). The agent is not told by the command itself.
        const lines = clean((ownerCommand(this.o.paths.root, `${name} ${arg}`) ?? []).join('\n')).split('\n');
        this.restate();
        return name === '/approve' && lines.length === 1 ? this.say(lines[0]!) : this.page(name === '/offers' ? 'waiting for your approval' : 'approval', lines);
      }
      default:
        // A command in the table (keeper/commands.ts) that nothing above carries out.
        this.say(`${name} is not a command here, and was not sent. /help lists them.`);
    }
  }

  // --- images ---

  /** Whether this client can read `path` itself: it can when it runs on the owner's machine, or the file is in the repo. */
  private readable(path: string): boolean {
    try {
      return statSync(this.local(path)).isFile();
    } catch {
      return false;
    }
  }

  private local(path: string): string {
    return path.startsWith('~/') ? join(this.o.env.HOME ?? '/', path.slice(2)) : path;
  }

  private full(): boolean {
    if (this.edit.chips.length + this.asks.filter((ask) => ask.origin === 'key' || ask.origin === 'command' || ask.origin === 'paste').length < IMAGES_PER_MESSAGE) return false;
    this.say(`A message carries at most ${IMAGES_PER_MESSAGE} images. Backspace at the start of the line removes the last one.`);
    return true;
  }

  /** Ctrl+V: the image in the clipboard of the owner's machine, which only the helper there can reach. */
  private fromClipboard(): void {
    if (this.held !== null) return this.say('Finish the image being attached before asking for another.');
    if (this.full()) return;
    const why = whyNoClipboard(this.clip.tool(), this.clip.there);
    if (why !== null) return this.say(why);
    const n = this.clip.ask('clipboard');
    if (n === null) return this.say('The request could not be left for the helper on your machine. ./one talk starts a new one.');
    this.asks.push({ n, origin: 'key', path: '', raw: '' });
  }

  /** A paste that names files and nothing else: each is asked for. Returns false for any other paste, which is text. */
  private pasted(text: string): boolean {
    const paths = pathsIn(text);
    if (paths === null) return false;
    if (!this.clip.there && !paths.some((path) => this.readable(path))) {
      if (!paths.some(namedLikeImage)) return false;
      this.say(`This client was started without its helper on your machine (./one talk starts one), so it cannot read ${paths.join(', ')} there. It was left as the text you pasted.`);
      return false;
    }
    for (const path of paths) this.bring(path, paths.length === 1 ? text.trim() : path, 'paste');
    return true;
  }

  /** Ask for the file at `path`: of the helper when there is one, else of this client's own disk. */
  private bring(path: string, raw: string, origin: Ask['origin']): void {
    const ask: Ask = { n: null, origin, path, raw };
    if (this.held !== null && origin !== 'enter') return this.say('Finish the image being attached before asking for another.');
    if (this.full()) {
      // Whatever ends the asking gives the keys back: a line held for a file that is never asked for would hold them for good.
      if (origin === 'enter') this.held = null;
      return;
    }
    if (this.clip.there) {
      ask.n = this.clip.ask('file', path);
      if (ask.n === null) return this.failed(ask, 'gone', '');
      this.asks.push(ask);
      return;
    }
    try {
      const file = this.local(path);
      const stat = statSync(file);
      if (!stat.isFile()) return this.failed(ask, 'not-file', '');
      if (stat.size > IMAGE_MAX_BYTES) return this.failed(ask, 'too-large', String(stat.size));
      this.arrived(ask, readFileSync(file));
    } catch (err) {
      const here = 'This client was started without its helper on your machine (./one talk starts one), and the file is not where this client can read it.';
      this.failed(ask, (err as { code?: unknown }).code === 'ENOENT' ? 'not-found' : 'not-file', here);
    }
  }

  /** Take the helper's answers that have come. */
  private answers(): void {
    for (let i = 0; i < this.asks.length;) {
      const ask = this.asks[i]!;
      const reply = this.clip.answer(ask.n!);
      if (reply === null) {
        i += 1;
        continue;
      }
      this.asks.splice(i, 1);
      this.dirty = true;
      if (reply.ok) this.arrived(ask, reply.bytes);
      else this.failed(ask, reply.code, clean(reply.detail).slice(0, 300));
    }
  }

  private arrived(ask: Ask, bytes: Uint8Array): void {
    // Codec work is asynchronous; serialize completions so paste order and enter/held-key handling
    // stay deterministic. The host helper and the source file are never modified.
    this.preparing = this.preparing.then(async () => {
      if (this.closed) return;
      this.dirty = true;
      const what = ask.origin === 'key' ? 'The clipboard\'s image' : ask.path;
      let image: Attachment;
      try {
        image = await keepFitted(this.root, bytes);
      } catch (err) {
        if (this.closed) return;
        if (err instanceof NotKept && err.message.startsWith('it is not')) return this.failed(ask, 'not-image', '');
        this.say(`${what} was not attached: ${err instanceof Error ? err.message : String(err)}.`);
        return this.release(ask, false);
      }
      if (this.closed) return;
      this.images.set(image.path, image);
      if (ask.origin === 'enter') {
        // Replace the path before replaying held keys: otherwise "look" replaces the path and drops
        // the chip attached to that old line.
        this.edit = { ...this.edit, text: '', cursor: 0, at: null };
      }
      this.release(ask, true, image);
    }).catch((err) => {
      // A codec failure must not poison the queue for every later attachment.
      if (!this.closed) {
        this.say(`${ask.path || 'The clipboard\'s image'} was not attached: ${err instanceof Error ? err.message : String(err)}.`);
        this.release(ask, false);
      }
    });
  }

  private failed(ask: Ask, code: string, detail: string): void {
    const limit = `the limit is ${IMAGE_MAX_BYTES / 1024 / 1024} MB for one image`;
    const size = Number(detail) > 0 ? sizeText(Number(detail)) : 'too large';
    if (ask.origin === 'key') {
      this.say(code === 'no-image' ? 'There is no image in the clipboard.'
        : code === 'too-large' ? `The clipboard's image is ${size}, and ${limit}. It was not attached.`
          : code === 'no-tool' ? whyNoClipboard(this.clip.tool(), true) ?? 'Your machine has no tool to read the clipboard with.'
            : code === 'gone' ? 'The helper on your machine did not answer. Leave and run ./one talk again to start a new one.'
              : `The clipboard could not be read${detail === '' ? '' : `: ${detail}`}.`);
      return;
    }
    // A path that was pasted or sent as a line and is no picture is the owner's words after all; only what was named as a picture, or asked for outright, gets an explanation.
    if (ask.origin === 'command' || namedLikeImage(ask.path)) {
      this.say(code === 'not-found' ? `No such file${this.clip.there ? ' on your machine' : ''}: ${ask.path}${!this.clip.there && detail !== '' ? `. ${detail}` : ''}`
        : code === 'not-image' ? `${ask.path} is not a PNG, JPEG, GIF or WebP image, so it was not attached.`
          : code === 'too-large' ? `${ask.path} is ${size}, and ${limit}. It was not attached.`
            : code === 'gone' ? 'The helper on your machine did not answer. Leave and run ./one talk again to start a new one.'
              : `${ask.path} is not a file that can be read.`);
    }
    this.release(ask, false);
  }

  /** What becomes of the text that named a file, once it is known whether the file was attached. */
  private release(ask: Ask, attached: boolean, image?: Attachment): void {
    if (ask.origin === 'paste' && !attached) this.edit = insert(this.edit, ask.raw);
    if (ask.origin !== 'enter') {
      if (image) {
        if (this.edit.chips.some((chip) => chip.path === image.path)) this.say('That image is attached already.');
        else if (this.edit.chips.length >= IMAGES_PER_MESSAGE) this.say(`A message carries at most ${IMAGES_PER_MESSAGE} images, so ${ask.path || 'that image'} was not attached. Backspace at the start of the line removes the last one.`);
        else this.edit = attach(this.edit, image);
      }
      return;
    }
    const held = this.held ?? [];
    this.held = null;
    if (attached) this.edit = this.edit.text.trim() === ask.raw.trim() ? { ...this.edit, text: '', cursor: 0, at: null } : this.edit;
    else if (!namedLikeImage(ask.path)) this.send(this.edit.text.trim());
    if (image && attached) {
      // Attach to the current line only after held typing has replaced the entered path. An Enter
      // among those keys sends immediately, with the image, instead of losing the chip.
      let sentImage = false;
      for (const key of held) {
        if (this.edit.chips.length >= IMAGES_PER_MESSAGE && !this.edit.chips.some(chip => chip.path === image.path)) break;
        if (key.kind === 'key' && key.name === 'enter' && !key.alt && !key.shift) {
          const text = this.edit.text.trim();
          if (text !== '' && this.edit.chips.length < IMAGES_PER_MESSAGE) {
            this.edit = attach(this.edit, image);
            this.send(text);
            sentImage = true;
          }
          continue;
        }
        this.key(key);
      }
      if (!sentImage && this.edit.chips.length < IMAGES_PER_MESSAGE && !this.edit.chips.some(chip => chip.path === image.path)) this.edit = attach(this.edit, image);
      this.dirty = true;
      return;
    }
    for (const key of held) this.key(key);
  }

  // --- the live region ---

  private paint(): void {
    if (this.closed) return;
    const pending = this.settle();
    const { cols, rows } = this.o.term.size();
    const g = this.g;
    const s = this.standing;
    const word = stateWord(s, this.alive());
    const now = this.now();
    if (now - this.publishedAt >= MEMORY_BADGE_MS && !this.surveying.offers) {
      this.publishedAt = now;
      // What git says of the lineage and its offers: asked of another program where there is one, and taken when it answers.
      let asked: OffersSurvey | Promise<OffersSurvey> | null = null;
      try { asked = (this.o.survey?.offers ?? surveyOffers)(this.o.paths.root, this.o.env); } catch { /* nothing known */ }
      if (asked instanceof Promise) {
        this.surveying.offers = true;
        void asked.then((found) => found, () => null).then((found) => {
          this.surveying.offers = false;
          if (this.closed) return;
          this.offers(found);
          this.updateOver(this.now());
          this.dirty = true;
          this.paint();
        });
      } else {
        this.offers(asked);
      }
      try {
        const approval = readApproval(this.o.paths.root);
        // The owner's yes from this client lies in their directory until the stem takes it, when the agent next asks: from then on the stem's own record says it.
        let given: string[] = [];
        try { given = readdirSync(this.o.paths.owner).filter((name) => name.endsWith('.mutation')).map((name) => readFileSync(join(this.o.paths.owner, name), 'utf8').trim()); } catch { /* none given */ }
        const asked = approval.asked !== undefined && approval.asked !== approval.approved ? approval.asked : '';
        const since = approval.at === undefined ? NaN : now - Date.parse(approval.at);
        const taken = asked === '' && approval.approved !== undefined && approval.approved !== s.current && since >= 0 && since < IN_PROGRESS_MS ? approval.approved : '';
        this.mutationWaiting = asked !== '' && !given.includes(asked) ? asked.slice(0, 12) : '';
        this.mutationPassing = (asked !== '' && given.includes(asked) ? asked : taken).slice(0, 12);
      } catch { this.mutationWaiting = ''; this.mutationPassing = ''; }
      // While the answer about the species is still on its way, nothing is concluded from the last one.
      if (!this.surveying.offers) this.updateOver(now);
    }
    const active = ['waking', 'thinking', 'mutating', 'starting'].includes(word) || word.startsWith('running ');
    const spin = active ? Math.floor(now / SPIN_MS) % g.spinner.length : 0;
    const clock = active && s.since !== null ? elapsed(now - s.since) : '';
    // What the brain says of the request under way, where it says anything: thought is told apart from a hang by this.
    // A request to the model while no turn is owed is the agent forming a memory (brain/sleep.ts): nothing else asks the model then.
    const remembering = word === 'resting' || word === 'waiting for you' ? this.beat(now, true) : '';
    const background = s.background || remembering !== '';
    const beat = !s.background && (word === 'thinking' || word === 'waking') ? this.beat(now) : '';
    const tip = Math.floor(now / TIP_MS);
    const stamp = `${remembering === '' ? '' : Math.floor(now / SPIN_MS)}|${s.trouble === null ? '' : `${s.trouble.failures}:${s.trouble.retryAt === null ? '' : Math.ceil((s.trouble.retryAt - now) / 30_000)}`}|${cols}x${rows}|${word}|${spin}|${clock}|${beat}|${this.name}|${s.current}|${tip}|${s.tool?.name}|${s.subagents.map(a => `${a.name}:${a.task}`).join('|')}|${this.publishPending}:${this.publishedCommit}:${this.offersWaiting}:${this.offersUnsent}:${this.speciesAhead}:${this.mutationWaiting}:${this.mutationPassing}:${this.updateTakenAt}:${this.bar}:${this.menu?.chosen}:${this.menu?.title}|${this.interrupting !== null}`;
    if (!this.dirty && stamp === this.painted) return;
    this.dirty = false;
    this.painted = stamp;

    const max = this.inline.width;
    const laid: Line[] = [];
    let before: Entry | undefined;
    // A turn nobody asked for is held back whole until it ends (keeper/tui/model.ts).
    // And nothing of it is shown while it goes on: what the agent does of its own is not the owner's conversation. The footer says what it is doing.
    for (const e of pending.filter((one) => one.open !== true).slice(-PENDING_SHOWN)) {
      laid.push(...Array.from({ length: gap(before, e) }, (): Line => []), ...entryRows(e, max, this.look));
      before = e;
    }
    const doing = word === 'waking' && s.tool !== null ? `waking ${g.sep} running ${s.tool.name}`
      : s.tool !== null && isMutationTool(s.tool.name) && word.startsWith('running ') ? 'asking for a mutation' : word;
    // What Esc would do now, where it would do anything: between two runs, or while the stem checks a mutation, there is no turn to stop.
    const stoppable = word === 'waking' || word === 'thinking' || word.startsWith('running ');
    // While the list of commands is open, Esc closes that and interrupts nothing, so the line does not say it would.
    const offered = this.offered();
    let list: Offered | null = null;
    // Read first what the journal says of the memory and of what failed: an action below is made from it.
    this.memoryBadges(now);
    const actions = this.actions();
    // The last action is there only while a job runs; when it goes, so does a choice of it.
    if (this.bar !== null && this.bar >= actions.length) { this.bar = null; this.menu = null; }
    const opened = this.bar === null ? undefined : actions[this.bar];
    if (this.menu === null && offered !== null) {
      const chosen = offered.matches[offered.chosen]!;
      const runs = chosen.name === offered.typed.name || takes(chosen) === 'none';
      list = { matches: offered.matches, chosen: offered.chosen, keys: ['Tab completes', runs ? 'Enter runs' : 'Enter completes', 'Esc closes', 'Up/Down choose'] };
    }
    const esc = this.interrupting !== null ? `interrupting ${g.ellipsis}` : stoppable && list === null ? 'esc to interrupt' : '';
    // The turn is owed and the last try at it failed: that is said, with when the next one is, in place of a spinner that would look like thought.
    const failed = s.trouble !== null && (word === 'thinking' || word === 'waking') ? s.trouble : null;
    const wait = failed === null || failed.retryAt === null ? '' : failed.retryAt > now ? `next try in ${Math.max(1, Math.ceil((failed.retryAt - now) / 60_000))} min` : 'trying again';
    const activity: Line | null = failed !== null
      ? [{ text: `${g.warn} `, style: { fg: 'warn', bold: true } }, { text: `${this.who === 'the agent' ? 'The agent' : this.who} cannot get an answer from the model`, style: { fg: 'warn', bold: true } },
        { text: ` ${g.sep} ${failed.failures} in a row${wait === '' ? '' : ` ${g.sep} ${wait}`} ${g.sep} ${failed.message}`, style: { fg: 'dim' } }]
      : active && !background
      ? [{ text: `${g.spinner[spin]} `, style: { fg: 'brand' } }, { text: `${this.who === 'the agent' ? 'The agent' : this.who} is ${doing}`, style: { bold: true } }, { text: `${clock === '' ? '' : ` ${g.sep} ${clock}`}${beat === '' ? '' : ` ${g.sep} ${beat}`}`, style: { fg: 'dim' } }, { text: esc === '' ? '' : ` ${g.sep} ${esc}`, style: { fg: 'faint' } }]
      : null;

    const model = clean(this.o.env.TENERAL_MODEL ?? '').slice(0, 40);
    const effort = clean(this.o.env.TENERAL_REASONING_EFFORT ?? '').slice(0, 16);
    const at = s.current === null ? 0 : s.known.indexOf(s.current) + 1;
    const generation = s.current === null ? '' : `${at > 0 ? `gen ${at} ` : ''}${shortSha(s.current)}`;
    const state = active ? '' : word;
    const waiting = this.asks.length > 0 ? (this.asks.some((ask) => ask.origin === 'key') ? 'asking your machine for the clipboard\'s image' : 'asking your machine for the file') : '';
    const chips = this.edit.chips.length;
    const hint = waiting !== '' ? `${waiting} ${g.ellipsis}`
      : chips > 0 ? `attached: ${this.edit.chips.map((_, i) => `image ${i + 1}`).join(', ')} ${g.sep} Backspace at the start removes the last`
      : this.queue.length > 0 ? `${this.queue.length} queued ${g.sep} Up takes the last back` : '';
    let context = '';
    if (s.usage !== null) {
      const window = (providers as { contextWindow?: unknown }).contextWindow;
      let known: number | null = null;
      try {
        const said: unknown = typeof window === 'function' ? window(this.o.env.TENERAL_PROVIDER ?? providers.DEFAULT_PROVIDER, this.o.env.TENERAL_MODEL ?? '') : null;
        known = typeof said === 'number' && said > 0 ? said : null;
      } catch { /* not known */ }
      context = [cacheUse(s.usage.input, s.usage.cached), contextUse(s.usage.input + s.usage.output, known)].filter((part) => part !== '').join(` ${g.sep} `);
    }
    this.inline.paint(liveRows({
      cols, rows, g,
      pending: laid,
      activity,
      subagents: s.subagents,
      edit: this.edit,
      inputFocused: this.bar === null,
      about: [model, effort === '' ? '' : `effort ${effort}`, state, ...(background ? [remembering === '' ? 'background: agenda' : 'background: remembering'] : []), ...this.memoryBadges(now), shortDir(clean(this.o.env.TENERAL_HOST_DIR || this.o.paths.root), g), generation],
      tip: this.tips()[tip % this.tips().length]!,
      context,
      hint,
      list,
      bar: { actions: actions.map(({ label, note, hot, icon, tone }) => ({ label: oneRow(label), note: oneRow(note), hot, icon, tone })), chosen: this.bar },
      menu: this.menu === null || opened === undefined ? null
        : { title: this.menu.title, icon: opened.icon, tone: opened.tone, items: this.menu.items.map((item) => ({ name: item.name, about: item.about, ...(item.run === null ? { says: true } : {}) })), chosen: this.menu.chosen },
    }),
      // What the owner opened or typed tall gives its rows back when it closes; everything else holds the input and footer where they are.
      list === null && this.menu === null && !this.edit.text.includes('\n') && this.edit.text.length < max - 8);
  }

  /** Things worth knowing, one at a time in the footer. Every one names a real key or command. */
  private tips(): string[] {
    return [
      '/help lists the keys and commands',
      'Alt+Enter starts a new line',
      'Tab shows what the tool calls returned',
      'Esc interrupts what it is doing',
      ...(this.clip.there ? ['Ctrl+V attaches the clipboard\'s image', 'drag an image file in to attach it'] : []),
      '/image <path> attaches an image file',
      'Up brings back what you sent before',
      '/generations lists the bodies it has lived in',
      '/history prints the earlier conversation',
      `Ctrl-C leaves; ${this.who} goes on`,
      './one talk --plain is this as plain text',
    ];
  }
}

/**
 * The talk client at the process's own terminal, until the owner leaves. However it ends (a key,
 * a signal, the terminal closing, an error in this program) the terminal is given back first.
 */
export async function runTalkScreen(p: Paths, env: Record<string, string | undefined>, banner: string | null, cage: string | null = null): Promise<number> {
  const filled = { ...env };
  for (const key of ['TENERAL_MODEL', 'TENERAL_PROVIDER', 'TENERAL_HEARTBEAT_MINUTES'] as const) filled[key] ??= envLine(p.root, key);
  const app = new TalkScreen({ term: terminal(env), paths: p, env: filled, banner, cage, survey: { memory: memoryApart, offers: offersApart } });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => app.close(0));
  const failed = (err: unknown) => {
    app.close(1);
    console.error(`talk: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  };
  process.on('uncaughtException', failed);
  process.on('unhandledRejection', failed);
  // Whatever else ends the process, the live region is not left on the terminal.
  process.on('exit', () => app.close(0));
  return app.run();
}
