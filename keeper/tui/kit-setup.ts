import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { authDir } from '../../brain/providers';
import { kitProfile, readKitSettings } from '../../body/kit-settings';
import { readInstalled } from '../../body/kits';
import { ensureKit, fitsBody, kitsOf, setupKit, setupOf, setupStatus, type KitSetup, type SetupUi, type Step } from '../kit-setup';
import { ACCENT, BOLD, DIM, GOOD, WARN, Pages, isKey, type Page, type PagesOptions } from './pages';
import { terminal, type Row, type Term } from './screen';
import { elapsed } from './view';
import { width as cells, type Line } from './text';

// The setup of a kit as screens: the steps of keeper/kit-setup.ts, one page at a time, and before
// them the list of the agent's kits with how each stands. What is asked, in what order, and what
// becomes of an answer stay in keeper/kit-setup.ts; this file shows a step and brings the answer
// back. A secret is never drawn.

/** One kit of the agent's, as the list shows it. */
export interface KitRow { name: string; version: string; description: string; status: 'none' | 'ready' | 'needed' | 'broken' | 'stale'; title: string; primal: boolean }

/** The agent's kits with how each stands with its owner, those that need something first. */
export function kitRows(root: string, primal: readonly string[] = []): KitRow[] {
  const kitsDir = kitsOf(root);
  const auth = authDir(root);
  const rows: KitRow[] = [];
  for (const [name, record] of Object.entries(readInstalled(kitsDir))) {
    let manifest: Record<string, unknown> = {};
    try { manifest = JSON.parse(readFileSync(join(kitsDir, name, 'kit.json'), 'utf8')) as Record<string, unknown>; } catch { /* shown as it is, with nothing to say of it */ }
    const setup = setupOf(manifest);
    const broken = setup !== null && 'problem' in setup;
    rows.push({
      name, version: record.version, description: typeof manifest.description === 'string' ? manifest.description : '',
      status: !fitsBody(root, name) ? 'stale' : broken ? 'broken' : setupStatus(setup as KitSetup | null, readKitSettings(auth, name), kitProfile(auth, name)),
      title: setup !== null && !('problem' in setup) ? setup.title : name, primal: primal.includes(name),
    });
  }
  const order = { stale: 0, needed: 1, broken: 2, ready: 3, none: 4 } as const;
  return rows.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
}

export interface KitScreenOptions extends PagesOptions {
  /** Runs a kit's program at the owner's terminal. Default: these pages give the terminal up while it runs, and take it back. */
  run?: SetupUi['run'];
}

export class KitScreens extends Pages {
  /** What stands at the right of the top row: the kit in hand. */
  private kit = '';
  private titleNow = 'Kits';
  /** What a kit said before its next question: shown with that question. */
  private notes: string[] = [];

  constructor(term: Term, private readonly ko: KitScreenOptions = {}) { super(term, ko); }

  protected override what(): string { return 'kits'; }
  protected override trail(): Line { return this.kit === '' ? [] : [{ text: `${this.g.reply} `, style: ACCENT }, { text: this.kit, style: BOLD }]; }

  /** The list. The index of the kit chosen, or null when the owner leaves. */
  async list(rows: readonly KitRow[], at = 0): Promise<number | null> {
    this.kit = '';
    this.facts = [];
    this.trouble = '';
    const nameWidth = Math.max(4, ...rows.map((row) => cells(row.name)));
    const badge = (row: KitRow): Line => (
      row.status === 'stale' ? [{ text: `${this.g.reasoning} for an earlier body`, style: WARN }]
        : row.status === 'needed' ? [{ text: `${this.g.reasoning} needs you`, style: WARN }]
        : row.status === 'ready' ? [{ text: `${this.g.ok} set up`, style: GOOD }]
          : row.status === 'broken' ? [{ text: `${this.g.reasoning} cannot be set up`, style: WARN }]
            : [{ text: `${this.g.sep} asks nothing`, style: DIM }]);
    const render = (): Page => {
      const out: Row[] = [[{ text: '  Kits', style: BOLD }], []];
      if (rows.length === 0) {
        out.push(...this.para('Your agent has taken no kit yet. It takes one with its `kit` tool when its work needs it, and `./one setup <kit>` takes one for it: zulip, telegram, codex and so on.', DIM));
        return { rows: out, hint: ['Enter leaves', 'Ctrl-C stops'] };
      }
      const waiting = rows.filter((row) => row.status === 'needed' || row.status === 'stale').length;
      out.push(...this.para(waiting === 0 ? 'What your agent has taken. None of them waits for you.' : `What your agent has taken. ${waiting === 1 ? 'One waits' : `${waiting} wait`} for something only you can give.`, DIM), []);
      let focus = 0;
      rows.forEach((row, i) => {
        const here = i === at;
        out.push([
          { text: here ? `  ${this.g.pointer} ` : '    ', style: ACCENT },
          { text: row.name.padEnd(nameWidth + 2), style: here ? BOLD : undefined },
          ...badge(row),
          ...(row.primal ? [{ text: `  ${this.g.sep} primal`, style: DIM }] : []),
        ]);
        if (here) { out.push(...this.aside([row.description === '' ? '(it does not say what it is for)' : row.description, `version ${row.version}`], 4), []); focus = out.length - 1; }
      });
      return { rows: out, focus, hint: ['Enter opens', 'Up/Down choose', 'q leaves', 'Ctrl-C stops'] };
    };
    const chosen = await this.ask<number | 'leave'>(render, (key) => {
      if (rows.length === 0) return isKey(key, 'enter') || isKey(key, 'escape') || (key.kind === 'text' && key.text === 'q') ? 'leave' : undefined;
      if (isKey(key, 'up')) at = Math.max(0, at - 1);
      else if (isKey(key, 'down')) at = Math.min(rows.length - 1, at + 1);
      else if (isKey(key, 'enter')) return at;
      else if (isKey(key, 'escape') || (key.kind === 'text' && key.text.toLowerCase() === 'q')) return 'leave';
      return undefined;
    }, 'one moment');
    return chosen === null || chosen === 'leave' ? null : chosen;
  }

  /** Something to read, with one key to go on. */
  async read(title: string, lines: string[]): Promise<void> {
    await this.ask(() => ({ rows: [...this.top(title), ...lines.flatMap((line) => [...this.para(line), []])], hint: ['Enter goes on', 'Ctrl-C stops'] }), (key) => (isKey(key, 'enter') || isKey(key, 'escape') ? true : undefined));
  }

  // --- the steps of a kit's setup ---

  begin(kit: string, setup: KitSetup, status: 'ready' | 'needed'): void {
    this.kit = kit;
    this.titleNow = setup.title;
    this.facts = [];
    this.trouble = '';
    this.notes = [...(setup.about === '' ? [] : [setup.about]), ...(status === 'ready' ? ['It is set up already. What you answer here replaces that, and Enter keeps what is there.'] : [])];
  }

  note(text: string): void { this.notes.push(text); }

  /** What was said since the last question, once, and under it what is asked. */
  private intro(question: string, more: string[] = []): string[] {
    const said = [...this.notes, question, ...more];
    this.notes = [];
    return said;
  }

  /** A kit's question. Not named `ask`: that is the pages' own, with which every page is shown. */
  ask_(step: Extract<Step, { kind: 'ask' | 'secret' }>, current: string | undefined): Promise<string | null> {
    const kept = step.kind === 'secret' ? [] : current === undefined ? [] : [`Enter keeps: ${current}`];
    return this.type(this.titleNow, this.intro(`${step.label}${step.hint === undefined ? '' : ` (${step.hint})`}`, [...kept, ...(step.optional === true ? ['It may be left empty.'] : [])]), step.kind === 'secret', 'one moment');
  }

  async choice(step: Extract<Step, { kind: 'choice' }>, current: string | undefined): Promise<string | null> {
    const at = await this.choose(this.titleNow, this.intro(step.label), step.options.map((option) => ({ label: option.label })), Math.max(0, step.options.findIndex((option) => option.value === current)));
    return at === null ? null : step.options[at]!.value;
  }

  async confirm(step: Extract<Step, { kind: 'confirm' }>, current: boolean | undefined): Promise<boolean | null> {
    const at = await this.choose(this.titleNow, this.intro(step.label), [{ label: 'Yes', key: 'y' }, { label: 'No', key: 'n' }], current === false ? 1 : 0);
    return at === null ? null : at === 0;
  }

  problem(why: string): void { this.trouble = why.replace(/[.\s]+$/, ''); }

  async busy<T>(says: string, work: Promise<T>): Promise<T> {
    this.working(says);
    return work;
  }

  /** What a check shows while it waits: its lines, the code in a frame of its own, and that it is waiting. */
  showing(lines: string[], code?: string): void {
    const since = this.now();
    this.show(() => ({
      rows: [...this.top(this.titleNow), ...lines.flatMap((line) => [...this.para(line), []]), ...(code === undefined ? [] : [...this.boxed(code), []]),
        [...this.spinner(), { text: 'waiting' }, { text: ` ${this.g.sep} ${elapsed(this.now() - since)}`, style: DIM }]],
      hint: ['Ctrl-C stops'],
    }));
  }

  async again(why: string): Promise<boolean | null> {
    const at = await this.choose(this.titleNow, [`It did not work: ${why}`], [{ label: 'Answer again', key: 'a' }, { label: 'Leave it as it was', key: 'l' }]);
    return at === null ? null : at === 0;
  }

  async runs(step: Extract<Step, { kind: 'run' }>, done: boolean): Promise<boolean | null> {
    const how = step.how === undefined ? [] : [step.how];
    const options = done
      ? [{ label: 'Leave it as it is', key: 'l' }, { label: 'Do it again', key: 'a', detail: ['The program takes this terminal while it runs, and these pages come back after it.', ...how] }]
      : [{ label: 'Do it now', key: 'd', detail: ['The program takes this terminal while it runs, and these pages come back after it.', ...how] }, { label: 'Leave it for later', key: 'l' }];
    const at = await this.choose(this.titleNow, this.intro(done ? `${step.label}: done before.` : step.label), options);
    return at === null ? null : done ? at === 1 : at === 0;
  }

  async run(argv: string[], env: Record<string, string | undefined>, types: boolean): Promise<number> {
    if (this.ko.run !== undefined) return this.ko.run(argv, env, types);
    // The program writes to the terminal itself: the pages give it up, and take it back when the program has ended.
    this.close();
    try {
      const child = Bun.spawn(argv, { env, stdin: types ? 'inherit' : 'ignore', stdout: 'inherit', stderr: 'inherit' });
      return await child.exited;
    } finally { this.start(); }
  }

  async end(o: { written: boolean; said: string[]; left: string[] }): Promise<void> {
    const render = (): Page => {
      const rows: Row[] = [[{ text: `  ${this.titleNow}`, style: BOLD }], []];
      o.said.forEach((line, i) => rows.push(...(o.written ? this.marked(line) : i === 0 ? this.marked(line, this.g.reasoning, WARN) : this.para(line, DIM, 4)), []));
      if (o.left.length > 0) {
        rows.push(...this.para('What is left, and is done elsewhere:'), []);
        for (const line of o.left) rows.push(...this.marked(line, this.g.sep, DIM), []);
      }
      return { rows, hint: ['Enter goes on', 'Ctrl-C stops'] };
    };
    await this.ask(render, (key) => (isKey(key, 'enter') || isKey(key, 'escape') ? true : undefined));
    this.titleNow = 'Kits';
  }
}
/** The pages as the engine's dialogue: its `ask` is the kit's question, not the page loop of the same name. */
export function dialogueOf(pages: KitScreens): SetupUi {
  return {
    begin: (kit, setup, status) => pages.begin(kit, setup, status), note: (text) => pages.note(text),
    ask: (step, current) => pages.ask_(step, current), choice: (step, current) => pages.choice(step, current), confirm: (step, current) => pages.confirm(step, current),
    problem: (why) => pages.problem(why), busy: (says, work) => pages.busy(says, work), showing: (lines, code) => pages.showing(lines, code), again: (why) => pages.again(why),
    runs: (step, done) => pages.runs(step, done), run: (argv, env, types) => pages.run(argv, env, types), end: (o) => pages.end(o),
  };
}

/** The list and, from it, the setup of whichever kit is opened; or one kit's setup alone when it is named. Returns the exit status. */
export async function runKitScreens(o: { root: string; kit?: string; primal?: readonly string[]; term?: Term; fetch?: typeof fetch; run?: SetupUi['run']; io?: Parameters<typeof ensureKit>[0]['io'] }, po: PagesOptions = {}): Promise<number> {
  // Leaving ends what a check started (a sign-in waiting for its code) before the program ends.
  const leaving = new AbortController();
  const pages = new KitScreens(o.term ?? terminal(), { ...po, ...(o.run === undefined ? {} : { run: o.run }), abort: () => { leaving.abort(); (po.abort ?? (() => { pages.close(); process.exit(1); }))(); } });
  pages.start();
  try {
    if (o.kit !== undefined) return await setupKit({ root: o.root, kit: o.kit, ui: dialogueOf(pages), signal: leaving.signal, ...(o.fetch === undefined ? {} : { fetch: o.fetch }) });
    let at = 0;
    for (;;) {
      const rows = kitRows(o.root, o.primal ?? []);
      const chosen = await pages.list(rows, Math.min(at, Math.max(0, rows.length - 1)));
      if (chosen === null) return 0;
      at = chosen;
      // One written for an earlier body is taken again first, as lines of text: the pages give the terminal up for it.
      if (rows[chosen]!.status === 'stale' && o.io !== undefined) { pages.close(); const here = await ensureKit({ root: o.root, kit: rows[chosen]!.name, io: o.io }); pages.start(); if (!here) continue; }
      await setupKit({ root: o.root, kit: rows[chosen]!.name, ui: dialogueOf(pages), signal: leaving.signal, ...(o.fetch === undefined ? {} : { fetch: o.fetch }) });
    }
  } finally { pages.close(); }
}
