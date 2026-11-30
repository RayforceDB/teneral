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
  /** The region ends on the last row of the screen: enough was written to have scrolled it there, and it has not been let up since. */
  private pinned = false;
  /** While pinned: the first history row on the screen, and how many history rows have scrolled off into the terminal's own scrollback. */
  private top = 0;
  private sunk = 0;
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
    const excess = Math.max(0, this.history.length - 20_000);
    if (excess > 0) this.history.splice(0, excess);
    if (this.anchor !== null) this.anchor = Math.max(0, this.anchor - excess);
    this.top = Math.max(0, this.top - excess);
    this.sunk = Math.max(0, this.sunk - excess);
    this.seen = Math.max(0, this.seen - excess);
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
      this.anchor = Math.max(0, this.history.length - this.queue.length - room);
      this.seen = this.history.length - this.queue.length;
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
    if (cols !== this.cols || rows !== this.rows) { this.pinned = false; this.fed = 0; }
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
      const end = Math.min(this.history.length, Math.max(this.anchor + room, this.seen));
      for (let i = 0; i < room; i++) {
        const row = this.anchor + i < end ? this.history[this.anchor + i] : undefined;
        out += `\x1b[${i + 1};1H${row === undefined ? '' : encode(row, max, depth)}\x1b[K`;
      }
      for (let i = 0; i < next.length; i++) out += `\x1b[${first + i + 1};1H${next[i]}\x1b[K`;
      out += `\x1b[${first + 1};1H`;
      if (this.seen >= this.history.length - this.queue.length) {
        // Committed rows already have their native transcript position. Only rows received while
        // anchored take the CRLF path; redraw the viewport afterward so those rows appear at once.
        for (const row of this.queue) out += `${encode(row, max, depth)}\x1b[K\r\n`;
        this.queue = [];
        this.anchor = null;
        // A page is written from the first row of the screen to its last: the region ends there now.
        this.pinned = true;
        this.top = this.sunk = Math.max(0, this.history.length - first);
        out += next.map((row) => `${row}\x1b[K`).join('\r\n');
        out += '\x1b[J';
        if (next.length > 1) out += `\x1b[${next.length - 1}A`;
        out += '\r';
      }
    } else if (this.queue.length > 0 || this.shown === null || this.shown.length !== next.length || cols !== this.cols) {
      const room = rows - next.length;
      const top = this.history.length - room;
      const known = this.pinned && this.shown !== null && next.length > 0 && top >= 0;
      // How many rows the region, with what is printed above it, is shorter than it was.
      const lost = known ? this.shown!.length - this.queue.length - next.length : 0;
      if (known && (lost > 0 || this.top !== this.sunk)) {
        // Rows the scrollback does not have yet leave by the top of the screen, as rows do; those it has are only written over.
        for (let left = top - this.sunk; left > 0;) {
          const n = Math.min(left, rows);
          for (let i = 0; i < n; i++) out += `\x1b[${i + 1};1H${encode(this.history[this.sunk + i]!, max, depth)}\x1b[K`;
          out += `\x1b[${rows};1H${'\n'.repeat(n)}`;
          this.sunk += n;
          left -= n;
        }
        // The screen from its first row: the finished rows that fit, and the region under them on the last rows.
        for (let i = 0; i < room; i++) out += `\x1b[${i + 1};1H${encode(this.history[top + i]!, max, depth)}\x1b[K`;
        for (let i = 0; i < next.length; i++) out += `\x1b[${room + i + 1};1H${next[i]}\x1b[K`;
        out += `\x1b[${room + 1};1H`;
        this.top = top;
      } else {
        // From the first row of the region: the finished rows, then the region anew, then nothing below it.
        for (const row of this.queue) out += `${encode(row, max, depth)}\x1b[K\r\n`;
        out += next.map((row) => `${row}\x1b[K`).join('\r\n');
        out += '\x1b[J';
        if (next.length > 1) out += `\x1b[${next.length - 1}A`;
        out += '\r';
        if (this.shown === null || next.length === 0) { this.pinned = false; this.fed = 0; }
        if (next.length > 0) {
          this.fed += this.queue.length;
          if (this.fed + next.length >= rows && top >= 0) this.pinned = true;
          if (this.pinned) this.top = this.sunk = top;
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

  /** Print what is queued, take the live region away and give the terminal back, its cursor under the last row printed. Safe to call twice. */
  stop(): void {
    if (!this.on) return;
    if (this.anchor !== null) {
      this.resume();
      this.paint(this.live);
    }
    this.anchor = null;
    this.paint([]);
    this.on = false;
    this.term.write('\x1b[0m\x1b[?1006l\x1b[?1002l\x1b[?2004l\x1b[?25h');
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

/** The process's own terminal. Writes are synchronous, so the last frame and the way out are never lost at exit. */
export function terminal(env: Record<string, string | undefined> = process.env): Term {
  const { stdin, stdout } = process;
  return {
    size: () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 }),
    write: (data) => {
      const bytes = Buffer.from(data, 'utf8');
      for (let offset = 0; offset < bytes.length;) {
        try {
          offset += writeSync(1, bytes, offset);
        } catch (err) {
          // A terminal that is slow to take it all is waited for; one that is gone ends the program quietly.
          if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') return;
        }
      }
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
