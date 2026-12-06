/// <reference lib="dom" />

// The agent's past as the agent is shown it, for its owner to read: the stretches its life is cut
// into and what it remembers of each, the wider memories, what it knows and means to do, its
// lessons, the same search its `recall` makes, and its events by fields. Everything is asked of
// the running body (body/door.ts), which answers with the functions the agent asks itself with:
// nothing here reads the journal, and nothing is worked out a second time.

type Row = Record<string, unknown>;
const ASKS = ['episodes', 'merges', 'known', 'lessons', 'find', 'events'] as const;
type Ask = typeof ASKS[number];
const NAMES: Record<Ask, string> = { episodes: 'Episodes', merges: 'Wider memories', known: 'Known and meant', lessons: 'Lessons', find: 'Search', events: 'Events' };
const TYPES = ['', 'stimulus', 'assistant', 'tool.intent', 'tool.result', 'note', 'mutation.requested', 'mutation.rejected', 'generation.promoted', 'generation.rolledback', 'offer.published'];

function el(tag: string, cls = '', ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  if (cls !== '') e.className = cls;
  for (const child of children) e.append(child);
  return e;
}
const str = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
const when = (ts: unknown): string => str(ts).slice(0, 16).replace('T', ' ');
function button(label: string, act: () => void, cls = 'past-btn'): HTMLButtonElement {
  const b = el('button', cls, label) as HTMLButtonElement;
  b.type = 'button';
  b.addEventListener('click', act);
  return b;
}

async function ask(what: string, args: Row = {}): Promise<Row> {
  try {
    const r = await fetch(`/past?ask=${encodeURIComponent(what)}&args=${encodeURIComponent(JSON.stringify(args))}`);
    return await r.json() as Row;
  } catch {
    return { why: 'It could not be asked just now.' };
  }
}

/** One event, as what it is and what it says. */
function eventRow(e: Row, open: (id: string) => void): HTMLElement {
  const label = e.type === 'stimulus' ? `said · ${str(e.source)}` : e.type === 'assistant' ? 'replied' : e.type === 'tool.intent' ? `called ${str(e.name)}` : e.type === 'tool.result' ? (e.ok === true ? 'result' : 'result · failed') : e.type === 'note' ? `note · ${str(e.kind)}` : str(e.type);
  const head = el('div', 'past-head', el('span', 'past-when', when(e.ts)), el('span', `past-kind k-${str(e.type).replace(/\./g, '-')}`, label));
  const id = str(e.id);
  if (id !== '') head.append(button('around', () => open(id), 'past-link'));
  const calls = Array.isArray(e.calls) && e.calls.length > 0 ? ` → ${(e.calls as unknown[]).map(str).join(', ')}` : '';
  return el('div', 'past-event', head, el('div', 'past-text', `${str(e.text)}${calls}`));
}

export function pastBrowser(): HTMLElement {
  const tabs = el('div', 'past-tabs');
  const body = el('div', 'past-body');
  const root = el('section', 'past', el('h3', '', 'Its past, as it is shown to it'), tabs, body);
  let at: Ask = 'episodes';
  const note = (text: string): HTMLElement => el('div', 'empty', text);
  const failed = (got: Row): boolean => { if (typeof got.why !== 'string') return false; body.replaceChildren(note(got.why)); return true; };

  /** The events around one, in place of what is shown, with the way back. */
  const around = async (id: string): Promise<void> => {
    const back = [...body.childNodes];
    body.replaceChildren(note('Asking…'));
    const got = await ask('around', { id, before: 12, after: 12 });
    if (failed(got)) { body.prepend(button('← back', () => body.replaceChildren(...back))); return; }
    const events = (got.events ?? []) as Row[];
    body.replaceChildren(button('← back', () => body.replaceChildren(...back)), ...events.map((e, i) => { const row = eventRow(e, (other) => { void around(other); }); if (i === got.at) row.classList.add('at'); return row; }));
  };
  const open = (id: string): void => { void around(id); };

  const episodes = async (before = '', into?: HTMLElement): Promise<void> => {
    const got = await ask('episodes', before === '' ? {} : { before });
    if (failed(got)) return;
    const list = (got.list ?? []) as Row[];
    const cards = list.map((e) => {
      const m = e.memory as Row | undefined;
      const within = e.within as Row | undefined;
      const card = el('article', `past-card${m === undefined ? ' bare' : ''}`,
        el('div', 'past-head', el('span', 'past-when', `${when(e.start)} – ${when(e.end).slice(11)}`), el('span', 'past-kind', `${str(e.events)} events`),
          ...(m === undefined ? [] : [el('span', `past-kind o-${str(m.outcome)}`, str(m.outcome))]),
          ...(within === undefined ? [] : [el('span', 'past-kind level', `told at level ${str(within.level)}`)])),
        el('div', 'past-title', m !== undefined ? str(m.title) : typeof e.refused === 'string' ? 'No memory could be formed' : 'Not remembered yet'),
        ...(m !== undefined ? [el('div', 'past-text', str(m.text))] : typeof e.refused === 'string' ? [el('div', 'past-text', e.refused)] : []));
      const events = el('div', 'past-events');
      let shown = false;
      card.append(button('read it word for word', async () => {
        shown = !shown;
        if (!shown) { events.replaceChildren(); return; }
        events.replaceChildren(note('Asking…'));
        const one = await ask('episode', { first: e.first });
        if (typeof one.why === 'string') { events.replaceChildren(note(one.why)); return; }
        const rows = (one.events ?? []) as Row[];
        events.replaceChildren(...rows.map((row) => eventRow(row, open)), ...(Number(one.total) > rows.length ? [note(`The first ${rows.length} of ${str(one.total)} events.`)] : []));
      }, 'past-link left'), events);
      return card;
    });
    const more = list.length === 0 ? [] : [button('Earlier', () => { const last = str(list.at(-1)!.start); const holder = el('div', ''); moreAt.replaceWith(holder); void episodes(last, holder); })];
    const moreAt = more[0] ?? el('span', '');
    const head = into === undefined ? [el('div', 'past-count', `${str(got.total)} episodes, ${str(got.remembered)} remembered, ${str(got.merges)} wider memories. The newest first.`)] : [];
    const all = [...head, ...(cards.length === 0 ? [note(before === '' ? 'Its conversation has no episode yet.' : 'Nothing earlier.')] : cards), moreAt];
    if (into === undefined) body.replaceChildren(...all); else into.replaceWith(...all);
  };

  const merges = async (): Promise<void> => {
    const got = await ask('merges');
    if (failed(got)) return;
    const list = (got.list ?? []) as Row[];
    body.replaceChildren(...(list.length === 0 ? [note('No memory stands for several episodes yet.')] : list.map((m) => el('article', 'past-card',
      el('div', 'past-head', el('span', 'past-when', `${when(m.start)} – ${when(m.end)}`), el('span', 'past-kind level', `level ${str(m.level)}`), ...(m.mechanical === true ? [el('span', 'past-kind', 'a list, no model wrote it')] : [])),
      el('div', 'past-title', str(m.title)), el('div', 'past-text', str(m.text))))));
  };

  const known = async (): Promise<void> => {
    const got = await ask('known');
    if (failed(got)) return;
    const counts = (got.counts ?? {}) as Row;
    const fact = (f: Row): HTMLElement => el('article', 'past-card', el('div', 'past-head', el('span', 'past-when', when(f.at)), el('span', 'past-kind', str(f.mark)), el('span', 'past-kind', str(f.source)),
      ...(typeof f.about === 'string' ? [el('span', 'past-kind', `about ${f.about}`)] : []), ...(typeof f.suspect === 'string' ? [el('span', 'past-kind o-failed', 'held back')] : []),
      button('where it was learned', () => open(str(f.episode)), 'past-link')), el('div', 'past-text', str(f.text)));
    const meant = (i: Row): HTMLElement => {
      const work = i.work as Row | undefined;
      return el('article', 'past-card', el('div', 'past-head', el('span', 'past-when', when(i.at)), el('span', 'past-kind', str(i.mark)),
        ...(i.waits === true ? [el('span', 'past-kind o-open', i.reminderWithdrawal ? (i.ended ? 'reminder withdrawn' : 'still open; reminder withdrawn') : 'waits for you')] : []), ...(work === undefined ? [] : [el('span', 'past-kind', str(work.status))]),
        ...(typeof i.ended === 'string' ? [el('span', `past-kind o-${i.ended}`, `${i.ended} ${when(i.endedAt)}`)] : []), button('where it was set', () => open(str(i.id)), 'past-link')),
        el('div', 'past-title', str(i.text)), ...(work === undefined ? [] : [el('div', 'past-text', `Next: ${str(work.next)}${typeof work.evidence === 'string' ? `\nSo far: ${work.evidence}` : ''}`)]));
    };
    const part = (title: string, n: unknown, rows: HTMLElement[], none: string): HTMLElement[] => [el('div', 'past-count', `${title}: ${str(n)}`), ...(rows.length === 0 ? [note(none)] : rows)];
    body.replaceChildren(
      ...part('What it means to do', counts.intentions, ((got.intentions ?? []) as Row[]).map(meant), 'It means to do nothing now.'),
      ...part('What it knows', counts.facts, ((got.facts ?? []) as Row[]).map(fact), 'It has set nothing down as known.'),
      ...part('What it closed, the last of them', counts.closed, ((got.closed ?? []) as Row[]).map(meant), 'It has closed nothing.'));
  };

  const lessons = async (): Promise<void> => {
    const got = await ask('lessons');
    if (failed(got)) return;
    const list = (got.list ?? []) as Row[];
    body.replaceChildren(...(list.length === 0 ? [note('It holds no lesson.')] : list.map((l) => el('article', 'past-card',
      el('div', 'past-head', el('span', 'past-when', when(l.at)), el('span', 'past-kind', str(l.mark)), el('span', `past-kind ${l.accepted === true ? 'o-done' : 'o-open'}`, l.accepted === true ? 'kept' : `a hypothesis until ${when(l.expiresAt).slice(0, 10)}`),
        button('where it was proposed', () => open(str(l.conversation)), 'past-link')),
      el('div', 'past-title', str(l.topic)), el('div', 'past-text', str(l.text))))));
  };

  const find = (): void => {
    const input = el('input', 'past-input') as HTMLInputElement;
    input.placeholder = 'What its recall is asked: words, or a question';
    const out = el('div', '');
    const run = async (): Promise<void> => {
      if (input.value.trim() === '') return;
      out.replaceChildren(note('Asking…'));
      const got = await ask('find', { question: input.value.trim(), limit: 15 });
      if (typeof got.why === 'string') { out.replaceChildren(note(got.why)); return; }
      const list = (got.list ?? []) as Row[];
      out.replaceChildren(el('div', 'past-count', `${list.length} found, ${got.by === 'store' ? 'asked of the database' : 'by reading the journal through'}, the best first.`), ...list.map((e) => eventRow(e, open)));
    };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') void run(); });
    body.replaceChildren(el('div', 'past-form', input, button('Search', () => { void run(); })), out);
    input.focus();
  };

  const events = (): void => {
    const type = el('select', 'past-input') as HTMLSelectElement;
    for (const name of TYPES) { const o = el('option', '', name === '' ? 'any type' : name) as HTMLOptionElement; o.value = name; type.append(o); }
    const field = (hint: string): HTMLInputElement => { const i = el('input', 'past-input') as HTMLInputElement; i.placeholder = hint; return i; };
    const source = field('tool, kind of note or source, whole'), has = field('holds this text'), days = field('days back, e.g. 1');
    const out = el('div', '');
    const q = (): Row => ({
      ...(type.value === '' ? {} : { type: type.value }), ...(source.value.trim() === '' ? {} : { sources: [source.value.trim()] }), ...(has.value.trim().length < 2 ? {} : { has: [has.value.trim()] }),
      ...(Number(days.value) > 0 ? { since: new Date(Date.now() - Number(days.value) * 86_400_000).toISOString() } : {}),
    });
    const show = async (): Promise<void> => {
      out.replaceChildren(note('Asking…'));
      const got = await ask('chosen', { q: q(), limit: 60 });
      if (typeof got.why === 'string') { out.replaceChildren(note(got.why)); return; }
      const list = (got.list ?? []) as Row[];
      out.replaceChildren(el('div', 'past-count', `${list.length} shown, the newest first.`), ...(list.length === 0 ? [note('None.')] : list.map((e) => eventRow(e, open))));
    };
    const tally = async (by: string): Promise<void> => {
      out.replaceChildren(note('Asking…'));
      const got = await ask('tallied', { q: q(), by });
      if (typeof got.why === 'string') { out.replaceChildren(note(got.why)); return; }
      const rows = (got.rows ?? []) as Row[];
      out.replaceChildren(...(rows.length === 0 ? [note('None.')] : rows.map((r) => el('div', 'past-tally', el('span', 'n', str(r.n)), el('span', '', str(r.key) === '' ? 'in all' : str(r.key))))));
    };
    body.replaceChildren(el('div', 'past-form', type, source, has, days), el('div', 'past-form', button('Show', () => { void show(); }),
      button('Count', () => { void tally('all'); }), button('by type', () => { void tally('type'); }), button('by source', () => { void tally('source'); }), button('by day', () => { void tally('day'); })), out);
  };

  const pick = (which: Ask): void => {
    at = which;
    for (const b of tabs.children) b.classList.toggle('on', (b as HTMLElement).dataset.ask === which);
    body.replaceChildren(note('Asking…'));
    if (which === 'episodes') void episodes();
    else if (which === 'merges') void merges();
    else if (which === 'known') void known();
    else if (which === 'lessons') void lessons();
    else if (which === 'find') find();
    else events();
  };
  for (const name of ASKS) { const b = button(NAMES[name], () => pick(name), 'past-tab'); b.dataset.ask = name; tabs.append(b); }
  pick(at);
  return root;
}
