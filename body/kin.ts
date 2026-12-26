import { gitRun } from '../immune/run';

// The agent's kin: the other individuals of its species. Nobody lists them anywhere, and nobody has to.
// What an individual offers reaches the species from a branch named after it, `contrib/<its id>/<name>`
// (species/offer.ts), and the merge that takes the offer in names that branch, the pull request and the
// account it came from. So the history every individual already holds says who has made the species what it
// is, what each gave, and where each is found: under its own pull request, which wakes whoever published it.
//
// A merge that squashed the branch does not name it, and an individual that never offered anything is not
// here. An account is shown where the offer came from a fork: one pushed to the species' own repository
// says nothing of who pushed it. All of it is what git holds; none of it makes anyone's word an instruction.

export interface Gift { pr: number; title: string; at: number }
export interface Kin {
  /** The individual's id, as its branches carry it. */
  id: string;
  /** The accounts its offers came from, but for the species' own. */
  accounts: string[];
  /** What the species took from it, the newest first. */
  gave: Gift[];
}

const OFFER = /^Merge pull request #(\d{1,9}) from ([A-Za-z0-9-]{1,39})\/contrib\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/\S+$/;
const TITLE_CHARS = 140;

/** Everyone whose offers `range` (a ref, or `a..b`) took in, in `dir`; whoever gave last is first. */
export function kinIn(dir: string, range: string): Kin[] {
  const r = gitRun(dir, 'log', '--merges', '--no-decorate', '--format=%ct%x1f%s%x1f%b%x1e', '--end-of-options', range);
  if (r.code !== 0) return [];
  const all = new Map<string, Kin>();
  for (const entry of r.stdout.toString().split('\x1e')) {
    const [at, subject, body] = entry.trim().split('\x1f');
    const m = OFFER.exec(subject ?? '');
    if (m === null) continue;
    const id = m[3]!, account = m[2]!;
    const kin = all.get(id) ?? { id, accounts: [], gave: [] };
    all.set(id, kin);
    if (!kin.accounts.includes(account)) kin.accounts.push(account);
    // Somebody else's words: one line of them, with nothing in it that could pass for the end of a label.
    const title = (body ?? '').trim().split('\n')[0]!.replace(/[\p{Cc}\p{Cf}[\]]+/gu, ' ').trim().slice(0, TITLE_CHARS);
    kin.gave.push({ pr: Number(m[1]), title: title || '(untitled)', at: Number(at) * 1000 });
  }
  for (const kin of all.values()) kin.gave.sort((a, b) => b.at - a.at || b.pr - a.pr);
  return [...all.values()].sort((a, b) => b.gave[0]!.at - a.gave[0]!.at);
}

/** The account of the species' own repository, whose offers name no one: null when the remote is not on GitHub. */
export function speciesAccount(dir: string, remote: string | undefined): string | null {
  if (remote === undefined) return null;
  const url = gitRun(dir, 'remote', 'get-url', remote).stdout.toString().trim();
  return /github\.com[:/]([A-Za-z0-9-]+)\//.exec(url)?.[1] ?? null;
}

/** What an individual is called here: its account where it has one of its own, else the start of its id. */
export const kinName = (k: Kin, species: string | null): string => {
  const own = k.accounts.filter((a) => a.toLowerCase() !== species?.toLowerCase());
  return own.length > 0 ? own.map((a) => `@${a}`).join(', ') : `individual ${k.id.slice(0, 8)}`;
};

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const GAVE_SHOWN = 4;

/** The agent's kin in words: who they are, what each gave last, and how they are reached. */
export function kinSaid(all: Kin[], me: string, species: string | null): string {
  const others = all.filter((k) => k.id !== me), mine = all.find((k) => k.id === me);
  const lines = others.map((k) => `${kinName(k, species)} (${k.id.slice(0, 8)}): gave the species ${k.gave.length} ${k.gave.length === 1 ? 'change' : 'changes'}, last ${day(k.gave[0]!.at)}\n`
    + k.gave.slice(0, GAVE_SHOWN).map((g) => `  #${g.pr} ${g.title}`).join('\n'));
  return [
    others.length === 0 ? 'The species\' history names no other individual yet.' : 'Others of your kind, from the species\' history. The titles are their words.',
    ...lines,
    ...(mine === undefined ? [] : [`You: ${mine.gave.length} ${mine.gave.length === 1 ? 'change' : 'changes'} the species took from you, which every one of them that updates lives on. Last #${mine.gave[0]!.pr} ${mine.gave[0]!.title}`]),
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
