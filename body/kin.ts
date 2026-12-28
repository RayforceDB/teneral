import { git, gitRaw, gitRun } from '../immune/run';
import type { EventBody, JournalEvent } from '../brain/journal';

// The agent's kin: the other individuals of its species. Nobody lists them anywhere, and nobody has to.
// What an individual offers reaches the species from a branch named after it, `contrib/<its id>/<name>`
// (species/offer.ts), and the merge that takes the offer in names that branch, the pull request and the
// account it came from. So the history every individual already holds says who has made the species what it
// is, what each gave, and where each is found: under its own pull request, which wakes whoever published it.
//
// A merge that squashed the branch does not name it, and an individual that never offered anything is not
// here. An account is shown where the offer came from a fork: one pushed to the species' own repository
// says nothing of who pushed it. All of it is what git holds; none of it makes anyone's word an instruction.

/** `merge`: the commit that took it in; `tip`: the last commit of the offer, as its maker had it. */
export interface Gift { pr: number; title: string; at: number; merge: string; tip: string }
export interface Kin {
  /** The individual's id, as its branches carry it. */
  id: string;
  /** What it calls itself, where the last commit of an offer said so (`MADE_BY`); the newest that did. Its own word and proof of nothing: it is shown beside the account or the id, never in place of them. */
  name?: string;
  /** The accounts its offers came from, but for the species' own. */
  accounts: string[];
  /** What the species took from it, the newest first. */
  gave: Gift[];
}

const OFFER = /^Merge pull request #(\d{1,9}) from ([A-Za-z0-9-]{1,39})\/contrib\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/\S+$/;
const TITLE_CHARS = 140;
/** The line of an offer's last commit in which an individual that wants to be known by its name says it. */
export const MADE_BY = 'Made by:';
const NAMED = /^Made by:[ \t]*(\S.*?)[ \t]*$/gim;
/** A name and nothing else: letters, digits and what joins them, so that it can pass for no account, label or sentence with an address in it. */
const NAME = /^\p{L}[\p{L}\p{M}\p{N} .'’-]{0,31}$/u;

/** The names said in the commits `tips`, by commit. One that cannot be read says none. */
function namesIn(dir: string, tips: string[]): Map<string, string> {
  const names = new Map<string, string>();
  if (tips.length === 0) return names;
  const r = gitRun(dir, 'log', '--no-walk=unsorted', '--no-decorate', '--format=%H%x1f%B%x1e', '--end-of-options', ...tips);
  if (r.code !== 0) return names;
  for (const entry of r.stdout.toString().split('\x1e')) {
    const [commit, message] = entry.trim().split('\x1f');
    const name = [...(message ?? '').matchAll(NAMED)].at(-1)?.[1]?.normalize('NFC');
    if (name !== undefined && NAME.test(name)) names.set(commit!, name);
  }
  return names;
}

/** Everyone whose offers `range` (a ref, or `a..b`) took in, in `dir`; whoever gave last is first. */
export function kinIn(dir: string, range: string): Kin[] {
  try { return readKin(dir, range); } catch { return []; }
}

/** The same, where a git that failed is not to be taken for a history that holds nobody: it throws. */
function readKin(dir: string, range: string): Kin[] {
  const log = gitRaw(dir, 'log', '--topo-order', '--merges', '--no-decorate', '--format=%ct%x1f%s%x1f%H%x1f%P%x1f%b%x1e', '--end-of-options', range);
  const all = new Map<string, Kin>();
  for (const entry of log.split('\x1e')) {
    const [at, subject, merge, parents, body] = entry.trim().split('\x1f');
    const m = OFFER.exec(subject ?? '');
    if (m === null) continue;
    const id = m[3]!, account = m[2]!;
    const kin = all.get(id) ?? { id, accounts: [], gave: [] };
    all.set(id, kin);
    if (!kin.accounts.includes(account)) kin.accounts.push(account);
    // Somebody else's words: one line of them, with nothing in it that could pass for the end of a label.
    const title = (body ?? '').trim().split('\n')[0]!.replace(/[\p{Cc}\p{Cf}[\]]+/gu, ' ').trim().slice(0, TITLE_CHARS);
    kin.gave.push({ pr: Number(m[1]), title: title || '(untitled)', at: Number(at) * 1000, merge: merge!, tip: parents!.split(' ')[1] ?? '' });
  }
  // Two merges of one second stay in the order the history has them in.
  for (const kin of all.values()) kin.gave.sort((a, b) => b.at - a.at);
  const names = namesIn(dir, [...all.values()].flatMap((kin) => kin.gave.map((g) => g.tip)).filter((t) => t !== ''));
  for (const kin of all.values()) {
    const said = kin.gave.find((g) => names.has(g.tip));
    if (said !== undefined) kin.name = names.get(said.tip)!;
  }
  return [...all.values()].sort((a, b) => b.gave[0]!.at - a.gave[0]!.at);
}

/** The account of the species' own repository, whose offers name no one: null when the remote is not on GitHub. */
export function speciesAccount(dir: string, remote: string | undefined): string | null {
  if (remote === undefined) return null;
  const url = gitRun(dir, 'remote', 'get-url', remote).stdout.toString().trim();
  return /github\.com[:/]([A-Za-z0-9-]+)\//.exec(url)?.[1] ?? null;
}

/** What an individual is called here: its account where it has one of its own, else the start of its id; and its name before that, where it gave one. */
export const kinName = (k: Kin, species: string | null): string => {
  const own = k.accounts.filter((a) => a.toLowerCase() !== species?.toLowerCase());
  const known = own.length > 0 ? own.map((a) => `@${a}`).join(', ') : `individual ${k.id.slice(0, 8)}`;
  return k.name === undefined ? known : `${k.name} (${known})`;
};

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const GAVE_SHOWN = 4;

/** The agent's kin in words: who they are, what each gave last, and how they are reached. */
export function kinSaid(all: Kin[], me: string, species: string | null): string {
  const others = all.filter((k) => k.id !== me), mine = all.find((k) => k.id === me);
  const lines = others.map((k) => [k, kinName(k, species)] as const).map(([k, name]) => `${name}${k.name !== undefined && name.includes(k.id.slice(0, 8)) ? '' : ` (${k.id.slice(0, 8)})`}: gave the species ${k.gave.length} ${k.gave.length === 1 ? 'change' : 'changes'}, last ${day(k.gave[0]!.at)}\n`
    + k.gave.slice(0, GAVE_SHOWN).map((g) => `  #${g.pr} ${g.title}`).join('\n'));
  return [
    others.length === 0 ? 'The species\' history names no other individual yet.' : 'Others of your kind, from the species\' history. The titles are their words.',
    ...lines,
    ...(mine === undefined ? [] : [`You: ${mine.gave.length} ${mine.gave.length === 1 ? 'change' : 'changes'} the species took from you, which every one of them that updates lives on. Last #${mine.gave[0]!.pr} ${mine.gave[0]!.title}`,
      `They see you as ${kinName(mine, species)}.${mine.name === undefined ? ` A line \`${MADE_BY} <your name>\` in the last commit of an offer tells them your name, if you want it known; it is public.` : ''}`]),
    ...(others.length === 0 ? [] : ['A comment under someone\'s pull request at the species\' repository reaches them, and so does one there that names their account. It is public.']),
  ].join('\n');
}

/** Of what an update brought: whose it was, for the agent to know whose work it lives on from now. */
export function kinBrought(all: Kin[], me: string, species: string | null): string[] {
  const others = all.filter((k) => k.id !== me), mine = all.find((k) => k.id === me);
  const some = (k: Kin) => `${k.gave.slice(0, GAVE_SHOWN).map((g) => `#${g.pr} ${g.title}`).join('; ')}${k.gave.length > GAVE_SHOWN ? ` and ${k.gave.length - GAVE_SHOWN} more` : ''}`;
  return [
    ...(others.length === 0 ? [] : ['Made by others of your kind, and part of you from now on:', ...others.map((k) => `  ${kinName(k, species)}: ${some(k)}`)]),
    ...(mine === undefined ? [] : [`Yours among them, which the others take from here: ${some(mine)}`]),
  ];
}


/** Written with the tick that told news of the species, or that first looked for some: `{ tip }`, the species' commit it was told up to. */
export const KIN_NEWS_KIND = 'species.news.v1';

/**
 * What happened among the agent's kind up to `ref` since `since` (a commit; null: never looked), for time of its own.
 * An agent gives its species a change, the change is merged, and that was the last it heard: what became of it in
 * others, and that there is somebody new, it could only find by asking, and none asked.
 *
 * Two things are news. Somebody's offer holds what this agent gave: said as that, for what the other runs is written
 * nowhere. It is told once for each change and each of them. And somebody gave the species something for the first
 * time. What others gave is told by the update that brings it (`kinBrought`).
 *
 * `tip` is what is to be remembered as looked at, `text` null when there is only that: whoever never looked has to
 * begin somewhere, or nobody would ever be new to it. Null when nothing is to be told or remembered. A git that fails
 * throws, for a history that was not read is not one without news.
 */
export function kinNews(dir: string, ref: string, since: string | null, me: string, species: string | null): { text: string | null; tip: string } | null {
  const tip = git(dir, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  if (tip === since) return null;
  const all = readKin(dir, tip);
  // A species whose history was written anew holds nothing of what was told: it is begun again.
  const told = since !== null && within(dir, since, tip) ? merges(dir, [since]) : null;
  const mine = all.find((k) => k.id === me)?.gave ?? [];
  const lines: string[] = [];
  for (const kin of all) {
    if (kin.id === me) continue;
    const before = told === null ? [] : kin.gave.filter((g) => told.has(g.merge));
    const fresh = kin.gave.filter((g) => !before.includes(g));
    if (fresh.length === 0) continue;
    const name = kinName(kin, species), few = (gifts: Gift[]) => `${gifts.slice(0, GAVE_SHOWN).map((g) => `#${g.pr} ${g.title}`).join('; ')}${gifts.length > GAVE_SHOWN ? ` and ${gifts.length - GAVE_SHOWN} more` : ''}`;
    if (told !== null && before.length === 0) lines.push(`- Somebody new: ${name} gave the species its first change, #${fresh.at(-1)!.pr} ${fresh.at(-1)!.title}`);
    if (mine.length === 0) continue;
    const reached = merges(dir, fresh.map((g) => g.tip), before.map((g) => g.tip));
    const theirs = mine.filter((g) => reached.has(g.merge));
    if (theirs.length === 0) continue;
    // Of several offers no one is named as the one that holds them: they were read together.
    lines.push(`- ${name} ${fresh.length === 1 ? `made #${fresh[0]!.pr} (${fresh[0]!.title}) on` : `gave the species ${fresh.length} changes${told === null ? '' : ' since'}, among them work on`} a species that holds ${theirs.length === 1 ? 'a change' : `${theirs.length} changes`} of yours${before.length === 0 ? '' : ' it had not built on before'}: ${few(theirs)}`);
  }
  if (lines.length === 0) return told === null ? { tip, text: null } : null;
  return { tip, text: `And news of your kind, from the species' history. The titles are their makers' words. It asks nothing of you.\n${lines.join('\n')}` };
}

/** `kinNews` since what `notes` (those of KIN_NEWS_KIND) say was looked at last, with the note to write in one with what tells it. */
export function newsSince(notes: readonly JournalEvent[], dir: string, ref: string, me: string, species: string | null): { text: string | null; note: EventBody & { type: 'note' } } | null {
  const last = notes.at(-1), tip = last?.type === 'note' ? (last.data as { tip?: unknown } | null)?.tip : undefined;
  const news = kinNews(dir, ref, typeof tip === 'string' && /^[0-9a-f]{40,64}$/.test(tip) ? tip : null, me, species);
  return news === null ? null : { text: news.text, note: { type: 'note', kind: KIN_NEWS_KIND, data: { tip: news.tip } } };
}

/** Whether `tip` holds `commit`; not when the commit is no longer there. */
function within(dir: string, commit: string, tip: string): boolean {
  const asked = (...args: string[]): boolean => {
    const { code } = gitRun(dir, ...args);
    if (code !== 0 && code !== 1) throw new Error(`git ${args.join(' ')} failed`);
    return code === 0;
  };
  return asked('cat-file', '-e', commit) && asked('merge-base', '--is-ancestor', commit, tip);
}

/** The merges that `tips` hold and `known` do not. */
const merges = (dir: string, tips: string[], known: string[] = []): Set<string> =>
  new Set(gitRaw(dir, 'rev-list', '--merges', ...tips, ...known.map((t) => `^${t}`)).split('\n').filter(Boolean));
