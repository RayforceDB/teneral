import { EMPTY, edit, layout, type Edit } from './editor';
import { KeyParser, type Key } from './keys';
import { Lifeline, Screen, flowHeight, type Row, type Term } from './screen';
import { clean, clip, width as cells, wrap, type Line } from './text';
import { SPIN_MS, glyphs, type Glyphs, type Style } from './theme';
import { elapsed } from './view';

// Pages at the owner's terminal: one question or one thing to read at a time, full-screen, with
// the keys that matter under it. The setup (keeper/tui/setup.ts) and the setup of a kit
// (keeper/tui/kit-setup.ts) are both made of these; what is asked and in what order is theirs.
// A key or a token is never drawn.

export const DIM: Style = { fg: 'dim' };
export const WARN: Style = { fg: 'warn' };
export const BOLD: Style = { bold: true };
export const GOOD: Style = { fg: 'good' };
export const ACCENT: Style = { fg: 'accent', bold: true };
/** Text is not set wider than this, however wide the terminal. */
export const MEASURE = 78;

export interface Page {
  rows: Row[];
  /** The keys that matter, the most needed first. On a narrow screen the later ones go, never the first. */
  hint: string[];
  cursor?: { row: number; col: number };
  /** The row that must stay in view when the page is taller than the screen. Default: the cursor's, else the first. */
  focus?: number;
}

export interface Option {
  label: string;
  /** Shown under the option while it is the one pointed at. */
  detail?: readonly string[];
  /** A letter that chooses it at once. */
  key?: string;
}

export const isCtrl = (key: Key, name: string): boolean => key.kind === 'key' && key.ctrl === true && key.name === name;
export const isKey = (key: Key, name: string): boolean => key.kind === 'key' && key.name === name && !key.ctrl && !key.alt;

export interface PagesOptions {
  now?: () => number;
  /**
   * Ctrl-C while nothing is asked, in the middle of a request, or the terminal gone for good:
   * there is no answer to give back, so the caller ends the program.
   */
  abort?: () => void;
  /** How often the terminal is asked whether it is still there. Default 15 s. */
  lifelineMs?: number;
}

export class Pages {
  protected readonly screen: Screen;
  protected readonly parser = new KeyParser();
  protected readonly now: () => number;
  protected readonly g: Glyphs;
  protected readonly lifeline: Lifeline;
  protected render: () => Page = () => ({ rows: [], hint: [] });
  /** Whoever waits for the next key. */
  protected pending: ((key: Key | null) => void) | null = null;
  /** A question is being asked; keys that arrive faster than it takes them wait here. */
  protected asking = false;
  protected queue: Key[] = [];
  /** Takes keys while nothing is asked: the wait for the sign-in. */
  protected background: ((key: Key) => void) | null = null;
  protected ended = false;
  protected open = false;
  protected stops: (() => void)[] = [];
  protected escape: ReturnType<typeof setTimeout> | undefined;
  /** Lines for the ordinary screen, printed once this one is left. */
  protected after: string[] = [];

  protected trouble = '';
  protected facts: string[] = [];

  constructor(protected readonly term: Term, private readonly po: PagesOptions = {}) {
    this.screen = new Screen(term);
    this.now = po.now ?? Date.now;
    this.g = glyphs(term.caps.utf8);
    // Pages nobody can answer any more must not sit there holding what they hold.
    this.lifeline = new Lifeline(term, () => this.po.abort?.(), po.lifelineMs);
  }

  /** Take the screen. */
  start(): void {
    if (this.open) return;
    this.open = true;
    this.screen.enter();
    const ticker = setInterval(() => this.paint(), SPIN_MS);
    this.stops.push(
      this.term.listen((text) => this.input(text), () => { this.ended = true; this.pending?.(null); }),
      this.term.onResize(() => this.paint()),
      () => clearInterval(ticker),
      () => this.lifeline.stop(),
    );
    this.lifeline.start();
    this.working('one moment');
  }

  /** Give the terminal back, and say on it what is worth keeping. `keep`: stay on the alternate screen for the run that follows at once. */
  close(keep = false): void {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.escape);
    for (const stop of this.stops) stop();
    this.screen.leave(keep);
    // With a carriage return of its own: whether the terminal adds one is not this program's to rely on.
    if (this.after.length > 0) this.term.write(`${this.after.join('\r\n')}\r\n`);
    this.after = [];
  }

  // --- keys ---

  protected input(text: string): void {
    clearTimeout(this.escape);
    for (const key of this.parser.feed(text)) this.dispatch(key);
    if (this.parser.pending) this.escape = setTimeout(() => this.settle(), 40);
  }

  /** What the key parser still holds back counts as pressed: a lone ESC is the Escape key. */
  settle(): void {
    clearTimeout(this.escape);
    for (const key of this.parser.flush()) this.dispatch(key);
  }

  protected dispatch(key: Key): void {
    if (key.kind === 'alive') return this.lifeline.heard();
    if (this.pending !== null) {
      const waiter = this.pending;
      this.pending = null;
      waiter(key);
    } else if (this.asking) {
      this.queue.push(key);
    } else if (this.background !== null) {
      this.background(key);
    } else if (isCtrl(key, 'c')) {
      this.po.abort?.();
    }
  }

  protected nextKey(): Promise<Key | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => { this.pending = resolve; });
  }

  /** Show a page and take keys until one of them settles it. Null: the owner stopped, or is gone. */
  protected async ask<T>(render: () => Page, onKey: (key: Key) => T | undefined, then = 'one moment'): Promise<T | null> {
    this.background = null;
    this.asking = true;
    try {
      for (;;) {
        this.show(render);
        const key = await this.nextKey();
        if (key === null || isCtrl(key, 'c')) return null;
        const answer = onKey(key);
        if (answer !== undefined) {
          this.working(then);
          return answer;
        }
      }
    } finally {
      // What was typed ahead of the next question is not an answer to it.
      this.asking = false;
      this.queue = [];
    }
  }

  // --- drawing ---

  protected show(render: () => Page): void {
    this.render = render;
    this.paint();
  }

  protected paint(): void {
    if (!this.open) return;
    const { cols, rows } = this.term.size();
    const page = this.render();
    const head = this.head(cols);
    const rule: Line = [{ text: ` ${this.g.rule.repeat(Math.max(1, Math.floor((cols - 2) / cells(this.g.rule))))}`, style: DIM }];
    // The name, a rule and a blank row above the page; a rule and the keys under it. A small window keeps its rows for the page.
    const framed = rows >= 24;
    const room = Math.max(1, rows - (framed ? 5 : 3));
    const height = (row: Row): number => (Array.isArray(row) ? 1 : flowHeight(row, cols));
    const tall = (list: { row: Row }[]): number => list.reduce((sum, { row }) => sum + height(row), 0);
    // A page taller than the screen first gives up its blank rows, then shows the part around its focus.
    let kept = page.rows.map((row, at) => ({ row, at }));
    if (tall(kept) > room) kept = kept.filter(({ row }) => !Array.isArray(row) || row.length > 0);
    if (tall(kept) > room) {
      const focus = page.focus ?? page.cursor?.row ?? 0;
      const last = Math.max(0, kept.findLastIndex(({ at }) => at <= focus));
      if (tall(kept.slice(0, last + 1)) > room) {
        // The title stays; under it, the rows that end at the focus.
        let from = last;
        while (from > 1 && tall(kept.slice(from - 1, last + 1)) < room) from -= 1;
        kept = [kept[0]!, ...kept.slice(Math.max(1, from))];
      }
    }
    const body: Row[] = [];
    let used = 0;
    let cursor: { row: number; col: number } | null = null;
    for (const { row, at } of kept) {
      if (used + height(row) > room) break;
      if (page.cursor && page.cursor.row === at) cursor = { row: used + (framed ? 3 : 2), col: page.cursor.col };
      body.push(row);
      used += height(row);
    }
    const pad: Line[] = Array.from({ length: room - used }, () => []);
    let parts = page.hint;
    while (parts.length > 1 && parts.join(` ${this.g.sep} `).length + 2 > cols) parts = parts.slice(0, -1);
    const hint = clip([{ text: ` ${parts.join(` ${this.g.sep} `)}`, style: DIM }], cols, { text: this.g.ellipsis, style: DIM });
    this.screen.paint({ rows: framed ? [head, rule, [], ...body, ...pad, rule, hint] : [head, [], ...body, ...pad, hint], cursor });
  }

  /** The first row: whose setup this is and, where there is room, what `trail` says of how far it is. */
  protected head(cols: number): Line {
    const name: Line = [{ text: ' teneral', style: ACCENT }, { text: `  ${this.what()}`, style: DIM }];
    const trail = this.trail();
    const wide = (line: Line): number => line.reduce((sum, span) => sum + cells(span.text), 0);
    const gap = cols - wide(name) - wide(trail) - 1;
    return gap >= 3 && trail.length > 0 ? [...name, { text: ' '.repeat(gap) }, ...trail] : name;
  }

  /** What these pages are, said beside the name at the top. */
  protected what(): string { return 'setup'; }
  /** How far through it the owner is, at the right of the top row. Nothing: no trail. */
  protected trail(): Line { return []; }

  protected width(): number {
    return Math.max(8, Math.min(MEASURE, this.term.size().cols - 2));
  }

  protected para(text: string, style?: Style, indent = 2): Line[] {
    const lead: Line = [{ text: ' '.repeat(indent) }];
    return clean(text).split('\n').flatMap((line) => wrap([{ text: line, style }], this.width(), lead));
  }

  /**
   * What a page says before it asks. A line of it that is nothing but an address is written in one
   * piece from the first column, so that selecting it gives the address back whole, and is a link
   * where the terminal knows links.
   */
  protected said(text: string): Row[] {
    return clean(text).split('\n').flatMap((line): Row[] => (/^https?:\/\/[\x21-\x7e]+$/.test(line.trim())
      ? [{ flow: line.trim(), ...(this.term.caps.links ? { link: line.trim() } : {}) }]
      : this.para(line)));
  }

  protected spinner(): Line {
    return [{ text: `  ${this.g.spinner[Math.floor(this.now() / SPIN_MS) % this.g.spinner.length]} `, style: { fg: 'accent' } }];
  }

  /** The top of every page: its title, and under it what is settled so far. */
  protected top(title: string): Row[] {
    const rows: Row[] = [[{ text: `  ${title}`, style: BOLD }], []];
    // The first is what was done; what follows it is said about it.
    this.facts.forEach((fact, i) => rows.push(...(i === 0 ? this.marked(fact) : this.para(fact, DIM, 4)), []));
    return rows;
  }

  /** A paragraph with a check mark before it: something that is settled. */
  protected marked(text: string, mark = this.g.ok, tone: Style = GOOD): Line[] {
    const lines = this.para(text, DIM, 4);
    if (lines.length > 0) lines[0] = [{ text: `  ${mark} `, style: tone }, ...lines[0]!.slice(1)];
    return lines;
  }

  /** The rows under the option pointed at, set off by a bar down their left. */
  protected aside(text: readonly string[], indent: number): Line[] {
    const lead: Line = [{ text: `${' '.repeat(indent)}${this.g.bar} `, style: DIM }];
    return text.flatMap((line) => wrap([{ text: clean(line), style: DIM }], this.width(), lead));
  }

  /** A few characters to be read and typed elsewhere, in a frame of their own. */
  protected boxed(text: string): Line[] {
    const [tl, tr, bl, br] = this.g.corners;
    const inner = `   ${text}   `;
    const side = this.g.rule.repeat(Math.ceil(cells(inner) / cells(this.g.rule)));
    return [
      [{ text: `  ${tl}${side}${tr}`, style: DIM }],
      [{ text: `  ${this.g.bar}`, style: DIM }, { text: inner, style: ACCENT }, { text: this.g.bar, style: DIM }],
      [{ text: `  ${bl}${side}${br}`, style: DIM }],
    ];
  }

  protected problemRows(): Row[] {
    return this.trouble === '' ? [] : [...this.para(`${this.trouble}; once more.`, WARN), []];
  }

  /** Between two questions, while a request is under way. */
  protected working(what: string): void {
    const since = this.now();
    this.background = null;
    this.show(() => ({ rows: [...this.top('One moment'), [...this.spinner(), { text: what }, { text: ` ${this.g.sep} ${elapsed(this.now() - since)}`, style: DIM }]], hint: ['Ctrl-C stops'] }));
  }

  protected choose(title: string, intro: string[], options: Option[], initial = 0, then?: string): Promise<number | null> {
    let at = initial;
    const render = (): Page => {
      const rows: Row[] = [...this.top(title)];
      for (const text of intro) rows.push(...this.said(text), []);
      let focus = 0;
      options.forEach((option, i) => {
        const here = i === at;
        rows.push([
          { text: here ? `  ${this.g.pointer} ` : '    ', style: { fg: 'accent', bold: true } },
          { text: `${i + 1}  `, style: DIM },
          { text: option.label, style: here ? BOLD : undefined },
        ]);
        if (here && option.detail) rows.push(...this.aside(option.detail, 7), []);
        if (here) focus = rows.length - 1;
      });
      const letters = options.filter((option) => option.key).map((option) => option.key).join(', ');
      return { rows, focus, hint: ['Enter confirms', 'Up/Down choose', 'Ctrl-C stops', `or press ${letters === '' ? `1-${options.length}` : letters}`] };
    };
    return this.ask(render, (key) => {
      if (isKey(key, 'up')) at = Math.max(0, at - 1);
      else if (isKey(key, 'down')) at = Math.min(options.length - 1, at + 1);
      else if (isKey(key, 'enter')) return at;
      else if (key.kind === 'text') {
        const n = Number(key.text);
        if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
        const byKey = options.findIndex((option) => option.key === key.text.toLowerCase());
        if (byKey !== -1) return byKey;
      }
      return undefined;
    }, then);
  }

  /** One line of text from the owner. `hidden`: a mark per character is shown, never the characters. */
  protected type(title: string, intro: string[], hidden: boolean, then?: string): Promise<string | null> {
    let line: Edit = EMPTY;
    const render = (): Page => {
      const rows: Row[] = [...this.top(title)];
      for (const text of intro) rows.push(...this.said(text), []);
      rows.push(...this.problemRows());
      const cols = this.term.size().cols;
      const mark: Line = [{ text: `  ${this.g.prompt} `, style: { fg: 'accent', bold: true } }];
      if (hidden) {
        const dots = Math.min([...line.text].length, Math.max(1, cols - 6));
        rows.push([...mark, { text: this.g.hidden.repeat(dots), style: DIM }]);
        return { rows, hint: ['Enter confirms', 'Ctrl-C stops', 'what you type is not shown'], cursor: { row: rows.length - 1, col: 4 + dots } };
      }
      const laid = layout(line.text, line.cursor, Math.max(2, cols - 5), 1);
      rows.push([...mark, { text: laid.rows[0] ?? '' }]);
      return { rows, hint: ['Enter confirms', 'Ctrl-C stops'], cursor: { row: rows.length - 1, col: 4 + laid.col } };
    };
    return this.ask(render, (key) => {
      if (isKey(key, 'enter')) {
        this.trouble = '';
        return line.text;
      }
      // One line only: a pasted line break ends nothing and is not kept.
      const flat: Key = key.kind === 'paste' ? { kind: 'paste', text: key.text.replace(/\n/g, '') } : key;
      if (flat.kind === 'key' && (flat.name === 'up' || flat.name === 'down' || flat.name === 'j')) return undefined;
      line = edit(line, flat) ?? line;
      return undefined;
    }, then);
  }
}
