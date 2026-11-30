import { writeSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { clean, clip, lineWidth, type Line } from './text';
import { capsOf, sgr, type Caps } from './theme';

// The terminal itself, in the two ways the owner's programs use it. `Screen` takes the alternate
// screen and paints whole frames onto it: the setup. `Inline` stays on the normal screen, prints
// what is finished once, to scroll away as any output does, and keeps a few live rows redrawn in
// place under it: the talk client. Either way only what differs is written, all in one write.

/** What a screen needs of a terminal. The real one is `terminal()`; tests give a made-up one. */
export interface Term {
  size: () => { cols: number; rows: number };
  write: (data: string) => void;
  /** Starts delivering what is typed, raw and unechoed. Returns how to stop. */
  listen: (onData: (text: string) => void, onEnd: () => void) => () => void;
  onResize: (handler: () => void) => () => void;
  caps: Caps;
  /** Whether something written since this was last asked did not reach the terminal: what is on the screen is then not what was written. A terminal that takes everything has none. */
  lost?: () => boolean;
}

/**
 * One long line the terminal wraps by itself, such as an address to copy: written in one piece
 * from the first column, so that selecting it gives one line back. `link` makes it a hyperlink
 * where the terminal knows how. It must be plain ASCII.
 */
export interface Flow {
  flow: string;
  link?: string;
}
export type Row = Line | Flow;

const isFlow = (row: Row): row is Flow => !Array.isArray(row);
/** The rows a flow takes on a screen `cols` wide. */
export const flowHeight = (flow: Flow, cols: number): number => Math.max(1, Math.ceil(flow.flow.length / Math.max(1, cols)));

export interface Frame {
  rows: Row[];
  /** Where the terminal's cursor is shown, counted from 0; null hides it. */
  cursor: { row: number; col: number } | null;
}

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?2004h';
/** Everything `ENTER` changed, put back. Safe to send twice. */
const LEAVE = '\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l';

/** What no row may hold: a control character, or one that reorders or hides the text beside it. */
const UNSAFE = /[\x00-\x1f\x7f-\x9f\u{61c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}\u{fff9}-\u{fffb}\u{e0000}-\u{e007f}]/u;
/**
 * The text of one span as it is written. Whoever lays a row out cleans what it shows; this is the
 * last door, for a path that forgot: nothing a terminal would act on passes it, whatever the row
 * was made from, and a line break or a tab is a blank.
 */
const safe = (text: string): string => (UNSAFE.test(text) ? clean(text).replace(/[\n\t]/g, ' ') : text);

/** A row with its colours, cut to `max` columns. */
function encode(row: Line, max: number, depth: Caps['depth']): string {
  const line = lineWidth(row) > max ? clip(row, max) : row;
  let text = '';
  for (const span of line) {
    const code = sgr(span.style, depth);
    const words = safe(span.text);
    text += code === '' || words === '' ? words : `\x1b[${code}m${words}\x1b[0m`;
  }
  return text;
}

export class Screen {
  private shown: string[] = [];
  private cursor = '';
  private size = { cols: 0, rows: 0 };
  private inside = false;

  constructor(private readonly term: Term) {}

  get active(): boolean {
    return this.inside;
  }

  enter(): void {
    this.inside = true;
    this.term.write(ENTER);
    this.invalidate();
  }

  /** Back to the screen that was there before. `keep`: stay on the alternate screen, for a program that takes over at once. */
  leave(keep = false): void {
    if (!this.inside) return;
    this.inside = false;
    this.term.write(keep ? '\x1b[?2004l\x1b[0m' : LEAVE);
  }

  /** The next frame is painted whole. */
  invalidate(): void {
    this.shown = [];
    this.cursor = '';
  }

  paint(frame: Frame): void {
    if (!this.inside) return;
    const { cols, rows } = this.term.size();
    const depth = this.term.caps.depth;
    let out = '';
    if (cols !== this.size.cols || rows !== this.size.rows || this.shown.length === 0) {
      this.size = { cols, rows };
      this.shown = [];
      out += '\x1b[0m\x1b[2J';
    }
    const next: string[] = [];
    for (const row of frame.rows) {
      if (next.length >= rows) break;
      const y = next.length;
      if (isFlow(row)) {
        const height = Math.min(flowHeight(row, cols), rows - y);
        const text = row.flow.slice(0, height * cols);
        const link = row.link !== undefined && this.term.caps.links;
        const body = `${link ? `\x1b]8;;${row.link}\x1b\\` : ''}\x1b[${sgr({ underline: true }, depth)}m${text}\x1b[0m${link ? '\x1b]8;;\x1b\\' : ''}`;
        next.push(`\x00${body}`);
        for (let i = 1; i < height; i++) next.push('\x00');
        if (next.slice(y, y + height).some((cell, i) => cell !== this.shown[y + i])) {
          for (let i = 0; i < height; i++) out += `\x1b[${y + i + 1};1H\x1b[2K`;
          out += `\x1b[${y + 1};1H${body}`;
        }
        continue;
      }
      let text = encode(row, cols, depth);
      // Erasing to the end of a row that is full to its last column would take that column's character with it.
      if (lineWidth(row) < cols) text += '\x1b[K';
      next.push(text);
      if (this.shown[y] !== text) out += `\x1b[${y + 1};1H${text}`;
    }
    for (let y = next.length; y < rows; y++) {
      next.push('\x1b[K');
      if (this.shown[y] !== '\x1b[K') out += `\x1b[${y + 1};1H\x1b[K`;
    }
    this.shown = next;
    const c = frame.cursor;
    const cursor = c === null ? '\x1b[?25l' : `\x1b[${Math.min(rows, c.row + 1)};${Math.min(cols, c.col + 1)}H\x1b[?25h`;
    if (out === '' && cursor === this.cursor) return;
    this.cursor = cursor;
    // Between these two marks a terminal that knows them shows nothing half-drawn; one that does not ignores them.
    this.term.write(`\x1b[?2026h\x1b[?25l${out}${cursor}\x1b[?2026l`);
  }
}

/**
 * The normal screen, used as any program's output is: what is finished is printed once and
 * scrolls away into the terminal's own scrollback, where the terminal's scrollbar, selection,
 * copy and search work on it; under it a live region of a few rows is redrawn in place.
 *
 * Normally the terminal's cursor rests between writes, hidden, on the first column of the live
 * region's first row, and it is only ever moved relative to there. That one rule is what keeps
 * the screen clean: whatever the terminal does to the rows when its window changes size (cut
 * them, or wrap them again and move them), the cursor stays with the row it was on, so erasing
 * from the cursor down takes exactly the live region, old shape and all, and nothing above it.
 * The cursor the owner sees in the input is drawn, as a cell with its colours swapped.
 * Paging is the exception: it names absolute rows, paints the conversation above the live region,
 * and puts that region at the terminal's bottom, so wheel and page keys never move the bottom UI.
 * New finished rows wait in the queue until the owner returns to the newest page or leaves.
 *
 * No row is ever written into the last column: a full row would leave the cursor waiting to
 * wrap, and terminals differ on what happens next.
 */
/** The most blank rows a held live region is given to keep its last row in place (`Inline.paint`). */
const HOLD_ROWS = 2;
/** Finished rows kept for paging. */
const HISTORY_ROWS = 20_000;
/** Finished rows that may wait unprinted while the owner reads an older page. Past it the page is left for the newest: the rows that wait must all still be among those kept. */
const QUEUE_ROWS = 10_000;

export class Inline {
  /** The live rows as they were last written; null when the region has to be written whole. */
  private shown: string[] | null = null;
  private live: Line[] = [];
  private cols = 0;
  private queue: Line[] = [];
  /** Finished rows retained for paging, bounded independently of the journal's size. */
  private history: Line[] = [];
  /** First history row shown in the paging viewport; null while the terminal follows output. */
  private anchor: number | null = null;
  /** Last history row the owner has seen, while anchored; new rows wait below it. */
  private seen = 0;
  private on = false;
  /** How many rows the region last had while it was held in place (`paint`), blank rows counted. */
  private height = 0;
  /** Rows written since the region's last row was last not known to be the screen's last: finished rows, and the region under them. */
  private fed = 0;
  /**
   * It is known where the client's rows stand on the screen: enough was written to have scrolled
   * the region to the screen's last row, and every row written since is accounted for. The screen
   * is then the client's from its first row: finished rows from `top` on, the region under them,
   * and `gap` empty rows under that.
   */
  private pinned = false;
  /** While pinned: the first history row on the screen, and how many history rows have scrolled off into the terminal's own scrollback. */
  private top = 0;
  private sunk = 0;
  /**
   * While pinned: the empty rows under the region. A region that lost rows where the conversation
   * is too short to come down to it (everything said fits on the screen with room to spare) ends
   * that many rows above the screen's last; what is written next takes those rows before anything
   * scrolls.
   */
  private gap = 0;
  private rows = 0;

  constructor(private readonly term: Term) {}

  get active(): boolean {
    return this.on;
  }

  /** The widest a row may be. */
  get width(): number {
    return Math.max(1, this.term.size().cols - 1);
  }

  start(): void {
    this.on = true;
    this.shown = null;
    // SGR wheel reports belong to the client while it runs; all other mouse events are left alone.
    this.term.write('\x1b[?25l\x1b[?2004h\x1b[?1002h\x1b[?1006h\r');
  }

  /** Rows that are finished: printed above the live region with the next `paint`, in order, never again. */
  print(rows: Line[]): void {
    this.history.push(...rows);
    this.queue.push(...rows);
    const excess = Math.max(0, this.history.length - HISTORY_ROWS);
    if (excess > 0) this.history.splice(0, excess);
    if (this.anchor !== null) this.anchor = Math.max(0, this.anchor - excess);
    this.top = Math.max(0, this.top - excess);
    this.sunk = Math.max(0, this.sunk - excess);
    this.seen = Math.max(0, this.seen - excess);
    if (this.anchor !== null && this.queue.length > QUEUE_ROWS) this.resume();
  }

  /** Page or wheel through only the rows above the live region. */
  page(delta: number, wheel = false): boolean {
    if (!this.on || delta === 0) return false;
    const { rows } = this.term.size();
    const room = Math.max(1, rows - Math.max(1, this.shown?.length ?? 0));
    if (room < 2) return false;
    const before = `${this.anchor}:${this.seen}`;
    if (this.anchor === null) {
      if (delta >= 0) return false;
      const committed = this.history.length - this.queue.length;
      // A conversation that fits over the region has nothing above it to page to. And its rows may
      // not be the only ones on the screen: what stood there before the client was started is the
      // owner's, and a page, which is written from the screen's first row, would write over it.
      if (committed <= room) return false;
      this.anchor = committed - room;
      this.seen = committed;
      // A page has the region on the screen's last rows. Where the terminal's own scrollback ends
      // is kept as it is known; where it is not (the window changed, or little was written since),
      // it is taken to end where the screen begins.
      if (!this.pinned) {
        this.top = this.sunk = this.anchor;
        this.pinned = true;
        this.gap = 0;
      }
    }
    const step = wheel ? 3 : room;
    const top = Math.max(0, this.history.length - room);
    this.anchor = Math.max(0, Math.min(top, this.anchor + delta * step));
    this.seen = Math.max(0, Math.min(this.history.length, this.seen + delta * step));
    if (delta > 0 && this.seen >= this.history.length - this.queue.length) this.resume();
    if (before === `${this.anchor}:${this.seen}`) return false;
    this.shown = null;
    return true;
  }

  /** Put the next paint at the live boundary; queued rows still belong to native scrollback. */
  private resume(): void {
    const { rows } = this.term.size();
    const room = Math.max(0, rows - (this.shown?.length ?? 0));
    this.anchor = Math.max(0, this.history.length - this.queue.length - room);
    this.seen = this.history.length - this.queue.length;
    this.shown = null;
  }

  /** Back to the newest conversation, without discarding what is being typed or drawn. */
  follow(): void {
    if (this.anchor === null) return;
    this.resume();
  }

  /** The live region is written whole with the next `paint`: after the window changed, or when asked to. */
  invalidate(): void {
    this.shown = null;
  }

  /**
   * Print what is queued and make the live region these rows. More rows than fit under one row of what was printed are dropped from the top.
   *
   * The region begins under the last finished row, so one that lost a row would end a row higher,
   * and what stands at its end, the input and the footer, would jump up and then down again with
   * every line that comes and goes above them. With `hold`, a region that became shorter is given
   * blank rows at its top instead, as many as keep its last row where it was, up to two; rows printed since
   * take their place first, so the gap closes with the next thing said. One that lost more rows than that moves up. Without `hold` the region
   * is drawn as given and its height is not remembered: that is for what the owner opened
   * themselves, a list or a tall input, which gives its rows back when it closes.
   *
   * Once the region ends on the last row of the screen it stays there. A region that lost more
   * rows than are held, or was not held, would otherwise end higher and leave the rows under it
   * empty until enough was said to push it down again. Instead the screen is written anew from its
   * first row: the last finished rows, as many as now fit, and the region under them, so the
   * conversation comes down to the region and not the region up to the conversation. The rows that
   * come back at the top are already in the terminal's scrollback, so from then on the screen is
   * written this way, and only rows the scrollback does not have are scrolled into it, until the
   * two agree again: the scrollback holds every finished row once, whatever opened and closed.
   */
  paint(live: Line[], hold = false): void {
    if (!this.on) return;
    const { cols, rows } = this.term.size();
    this.live = live;
    const depth = this.term.caps.depth;
    const max = Math.max(1, cols - 1);
    const most = Math.max(1, rows - 1);
    let next = live.slice(-most).map((row) => encode(row, max, depth));
    // A window that changed its width has moved every row: there is no place left to hold.
    if (cols !== this.cols || live.length === 0) this.height = 0;
    // Where the region ends is known only by what was written since the window last had this size.
    if (cols !== this.cols || rows !== this.rows) { this.pinned = false; this.fed = 0; this.gap = 0; }
    this.rows = rows;
    if (live.length > 0) {
      // While the owner pages, what is queued is not printed and takes no row's place yet.
      const printed = this.anchor === null ? this.queue.length : 0;
      // Only a row or two is held: that is what comes and goes while the agent works. A region that lost more than that has changed its shape, and a wide gap would stand over the input for nothing.
      const kept = Math.min(most, this.height - printed, next.length + HOLD_ROWS);
      if (kept > next.length) next = [...Array.from({ length: kept - next.length }, () => ''), ...next];
      if (this.anchor === null) this.height = hold ? next.length : Math.max(0, this.height - printed);
    }
    let out = '';
    if (this.anchor !== null) {
      out += '\r';
      const first = Math.max(0, rows - Math.max(1, next.length));
      const room = Math.max(0, first);
      const committed = this.history.length - this.queue.length;
      if (this.seen >= committed) {
        // Back at the newest. The scrollback holds the finished rows up to `sunk`, as it did when
        // the owner began to page: a page is written over the screen and scrolls nothing. The
        // region may be taller or lower now than it was then, and rows came meanwhile; so the rows
        // between what the scrollback has and what the screen will now begin with leave by the top
        // of the screen, each once, and the screen is written from its first row. With a lower
        // region the screen begins before `sunk`: those rows stand on it again, as after anything
        // that gave rows back (see above), until the two agree.
        const top = Math.max(0, this.history.length - room);
        // A window that changed while the owner paged: nothing is known of what the terminal kept.
        if (!this.pinned) this.sunk = Math.max(0, Math.min(committed - room, top));
        this.queue = [];
        this.anchor = null;
        out += this.sink(top, rows, max, depth);
        // The region stands under the last finished row: on the screen's last rows, unless everything said is shorter than the room over it.
        const body = Math.min(room, this.history.length - top);
        for (let i = 0; i < body; i++) out += `\x1b[${i + 1};1H${encode(this.history[top + i]!, max, depth)}\x1b[K`;
        out += `\x1b[${body + 1};1H${next.map((row) => `${row}\x1b[K`).join('\r\n')}\x1b[J`;
        if (next.length > 1) out += `\x1b[${next.length - 1}A`;
        out += '\r';
        // A page is written from the first row of the screen: where everything stands is known now.
        this.pinned = true;
        this.top = top;
        this.gap = room - body;
      } else {
        const end = Math.min(this.history.length, Math.max(this.anchor + room, this.seen));
        for (let i = 0; i < room; i++) {
          const row = this.anchor + i < end ? this.history[this.anchor + i] : undefined;
          out += `\x1b[${i + 1};1H${row === undefined ? '' : encode(row, max, depth)}\x1b[K`;
        }
        for (let i = 0; i < next.length; i++) out += `\x1b[${first + i + 1};1H${next[i]}\x1b[K`;
        out += `\x1b[${first + 1};1H`;
      }
    } else if (this.queue.length > 0 || this.shown === null || this.shown.length !== next.length || cols !== this.cols) {
      const room = rows - next.length;
      const top = this.history.length - room;
      const known = this.pinned && this.shown !== null && next.length > 0 && top >= 0;
      // How many rows the region, with what is printed above it, is shorter than it was.
      const lost = known ? this.shown!.length - this.queue.length - next.length : 0;
      if (known && (lost > 0 || this.top !== this.sunk || this.gap > 0)) {
        // Rows the scrollback does not have yet leave by the top of the screen, as rows do; those it has are only written over.
        out += this.sink(top, rows, max, depth);
        // The screen from its first row: the finished rows that fit, and the region under them on the last rows.
        for (let i = 0; i < room; i++) out += `\x1b[${i + 1};1H${encode(this.history[top + i]!, max, depth)}\x1b[K`;
        for (let i = 0; i < next.length; i++) out += `\x1b[${room + i + 1};1H${next[i]}\x1b[K`;
        out += `\x1b[${room + 1};1H`;
        this.top = top;
        this.gap = 0;
      } else {
        // From the first row of the region: the finished rows, then the region anew, then nothing below it.
        for (const row of this.queue) out += `${encode(row, max, depth)}\x1b[K\r\n`;
        out += next.map((row) => `${row}\x1b[K`).join('\r\n');
        out += '\x1b[J';
        if (next.length > 1) out += `\x1b[${next.length - 1}A`;
        out += '\r';
        if (this.shown === null || next.length === 0) { this.pinned = false; this.fed = 0; this.gap = 0; }
        if (this.pinned) {
          // Written from the region's first row, where the finished rows on the screen end: what does not fit on the screen any more has left by its top, and what is left under the region is empty.
          const bottom = this.history.length - this.top + next.length;
          this.top += Math.max(0, bottom - rows);
          this.sunk = Math.max(this.sunk, this.top);
          this.gap = Math.max(0, rows - bottom);
        } else if (next.length > 0) {
          this.fed += this.queue.length;
          if (this.fed + next.length >= rows && top >= 0) {
            this.pinned = true;
            this.top = this.sunk = top;
            this.gap = 0;
          }
        }
      }
      this.queue = [];
    } else {
      for (let i = 0; i < next.length; i++) {
        if (next[i] === this.shown[i]) continue;
        out += `${i > 0 ? `\x1b[${i}B` : ''}${next[i]}\x1b[K${i > 0 ? `\x1b[${i}A` : ''}\r`;
      }
    }
    this.cols = cols;
    this.shown = next;
    if (out === '') return;
    // Between these two marks a terminal that knows them shows nothing half-drawn; one that does not ignores them.
    this.term.write(`\x1b[?2026h\r${out}\x1b[?2026l`);
  }

  /**
   * The finished rows from `sunk` up to `top` leave by the top of the screen into the terminal's
   * scrollback, in order: each is written on the screen's first rows and scrolled off from its
   * last. Whatever stood on the screen goes with them, so the caller writes the screen anew.
   */
  private sink(top: number, rows: number, max: number, depth: Caps['depth']): string {
    let out = '';
    for (let left = top - this.sunk; left > 0;) {
      const n = Math.min(left, rows);
      for (let i = 0; i < n; i++) {
        const row = this.history[this.sunk + i];
        out += `\x1b[${i + 1};1H${row === undefined ? '' : encode(row, max, depth)}\x1b[K`;
      }
      out += `\x1b[${rows};1H${'\n'.repeat(n)}`;
      this.sunk += n;
      left -= n;
    }
    return out;
  }

  /**
   * Leaving while the screen begins with rows the scrollback already has (a list or a tall input
   * was closed, and the conversation came down to the region): left so, those rows would stand
   * twice in what the owner scrolls back through. The screen is written once more from its first
   * row with only what the scrollback does not have, what is queued with it, and nothing under it.
   */
  private settle(rows: number, cols: number): void {
    const depth = this.term.caps.depth;
    const max = Math.max(1, cols - 1);
    const keep = Math.max(0, Math.min(this.history.length - this.sunk, rows - 1));
    let out = this.sink(this.history.length - keep, rows, max, depth);
    for (let i = 0; i < keep; i++) out += `\x1b[${i + 1};1H${encode(this.history[this.history.length - keep + i]!, max, depth)}\x1b[K`;
    out += `\x1b[${keep + 1};1H\x1b[J`;
    this.queue = [];
    this.shown = [];
    this.live = [];
    this.top = this.sunk = this.history.length - keep;
    this.term.write(`\x1b[?2026h\r${out}\x1b[?2026l`);
  }

  /** Print what is queued, take the live region away and give the terminal back, its cursor under the last row printed. Safe to call twice. */
  stop(): void {
    if (!this.on) return;
    // Whatever goes wrong in the last frame, the terminal gets its cursor, its paste mode and its mouse back.
    try {
      if (this.anchor !== null) {
        this.resume();
        this.paint(this.live);
      }
      this.anchor = null;
      const { cols, rows } = this.term.size();
      if (this.pinned && this.top < this.sunk && cols === this.cols && rows === this.rows) this.settle(rows, cols);
      else this.paint([]);
    } finally {
      this.on = false;
      this.term.write('\x1b[0m\x1b[?1006l\x1b[?1002l\x1b[?2004l\x1b[?25h');
    }
  }
}

/**
 * Whether the terminal is still there. A program started with `docker exec` is not told when
 * the terminal that started it goes away: nothing is hung up, no input ends, and it would sit
 * there for good. So it asks. Every so often the terminal is sent a status request, which a
 * terminal answers at once (the answer comes in with the keys, as `alive`). Two requests in a
 * row without an answer, from a terminal that has answered before, and it is gone.
 */
export class Lifeline {
  /** A terminal that has never answered may be one that never does; it is not taken for gone. */
  private answered = false;
  private unanswered = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly term: Term, private readonly gone: () => void, private readonly everyMs = 15_000) {}

  start(): void {
    this.ask();
    this.timer = setInterval(() => {
      if (this.answered && this.unanswered >= 2) this.gone();
      else this.ask();
    }, this.everyMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  heard(): void {
    this.answered = true;
    this.unanswered = 0;
  }

  private ask(): void {
    this.unanswered += 1;
    this.term.write('\x1b[5n');
  }
}

/** How long a terminal that takes nothing is waited for within one write, and how long between two tries. */
export const STALL_MS = 1000;
const STALL_STEP_MS = 5;

/**
 * Writes all of `bytes` through `put`, which returns how many it took or throws as `writeSync`
 * does. A terminal that is slow to take it all is waited for, a moment at a time, but not for
 * good: one that takes nothing for `STALL_MS` is given up on, and from then on what is written is
 * dropped at once, until it takes something again. Without that bound a terminal that stopped
 * reading would hold the program inside this loop, where it can neither notice that the terminal
 * is gone (`Lifeline`) nor do anything else. Returns false when something was dropped.
 */
export function writeAll(put: (bytes: Uint8Array, offset: number) => number, bytes: Uint8Array, state: { stalled: boolean }, pause: (ms: number) => void = (ms) => Bun.sleepSync(ms)): boolean {
  let waited = 0;
  for (let offset = 0; offset < bytes.length;) {
    try {
      const n = put(bytes, offset);
      offset += n;
      if (n > 0) { waited = 0; state.stalled = false; }
    } catch (err) {
      // One that is gone ends the program quietly.
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') return false;
      if (state.stalled || waited >= STALL_MS) {
        state.stalled = true;
        return false;
      }
      pause(STALL_STEP_MS);
      waited += STALL_STEP_MS;
    }
  }
  return true;
}

/** The process's own terminal. Writes are synchronous, so the last frame and the way out are never lost at exit. */
export function terminal(env: Record<string, string | undefined> = process.env): Term {
  const { stdin, stdout } = process;
  const state = { stalled: false };
  let lost = false;
  return {
    size: () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 }),
    write: (data) => {
      if (!writeAll((bytes, offset) => writeSync(1, bytes, offset), Buffer.from(data, 'utf8'), state)) lost = true;
    },
    lost: () => {
      // Asked only once the terminal takes what it is given again: until then there is nothing to draw anew onto.
      if (!lost || state.stalled) return false;
      lost = false;
      return true;
    },
    listen: (onData, onEnd) => {
      const decoder = new StringDecoder('utf8');
      const data = (chunk: Buffer) => onData(decoder.write(chunk));
      stdin.setRawMode(true);
      stdin.on('data', data);
      stdin.on('end', onEnd);
      stdin.on('error', onEnd);
      stdin.resume();
      return () => {
        stdin.off('data', data);
        stdin.off('end', onEnd);
        stdin.off('error', onEnd);
        try { stdin.setRawMode(false); } catch { /* the terminal is gone */ }
        stdin.pause();
      };
    },
    onResize: (handler) => {
      stdout.on('resize', handler);
      return () => { stdout.off('resize', handler); };
    },
    caps: capsOf(env),
  };
}
