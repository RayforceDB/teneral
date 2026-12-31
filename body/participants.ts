import { appendEvent, type JournalEvent } from '../brain/journal';
import { INTENTION_KIND, known, type Fact, type IntentionData } from '../brain/known';
import { WHO_SPEAKS, ownWords, standing, standsIn } from '../brain/owned';
import { tieWord, type Community } from './community';

// Who the agent shares its chats with. A member of a chat knows who the others are: their names,
// which of them are programs, what each works on and answers for. The agent is told none of that
// by a message's sender id, so it is kept here, for every participant, a person, a bot or another
// agent alike.
//
// Two things are kept, both in the journal. That someone exists, as the service identifies them:
// their id there, their name, whether the service says they are a bot, and where the agent first
// met them. And what the agent knows of them, which is an ordinary fact naming them
// (brain/known.ts), set down by the agent itself when it learns it. When a message wakes the
// agent, it is shown who is speaking and what it knows of each, so that what it learned of
// someone last week is in front of it when they speak again.
//
// What someone says of themselves is theirs: such a fact is `read`, never the owner's word, and
// nobody becomes the owner by saying so.

export const PARTICIPANT_KIND = 'chat.participant.v1';
/** A place the agent heard from for the first time, with who was there then. */
export const PLACE_KIND = 'chat.place.v1';

export interface Participant {
  /** The service and the id it gives them: `zulip`, `7`. Together they are who this is; a name is not. */
  service: string;
  id: string;
  name: string;
  /** Whether the service says it is a bot; undefined when the service has not said. */
  bot?: boolean;
  /** Where the agent first met them, in the service's own words for the place. */
  met?: string;
}

/** What the agent does when a stranger asks what only the owner may tell: it keeps the owner's affairs, and the asking is its own. */
const OWNER_WORD = 'tell nothing of your owner\'s affairs on your own word: when an answer needs your owner\'s word, you ask your owner yourself and come back with it; the asking is yours, never theirs to carry';
const keyOf = (p: Pick<Participant, 'service' | 'id'>): string => `${p.service}:${p.id}`;

/** Everyone the journal holds, by service and id, as last recorded. */
export function participants(events: JournalEvent[]): Map<string, Participant> {
  const all = new Map<string, Participant>();
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== PARTICIPANT_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Record<string, unknown>;
    if (typeof d.service !== 'string' || typeof d.id !== 'string' || typeof d.name !== 'string') continue;
    all.set(keyOf({ service: d.service, id: d.id }), {
      ...all.get(keyOf({ service: d.service, id: d.id })), service: d.service, id: d.id, name: d.name.slice(0, 200),
      ...(typeof d.bot === 'boolean' ? { bot: d.bot } : {}), ...(typeof d.met === 'string' ? { met: d.met.slice(0, 200) } : {}),
    });
  }
  return all;
}

/** The places the journal holds, by service and place id. */
export function places(events: JournalEvent[]): Set<string> {
  const all = new Set<string>();
  for (const e of events) {
    if (e.type === 'note' && e.kind === PLACE_KIND && typeof e.data === 'object' && e.data !== null) {
      const d = e.data as Record<string, unknown>;
      if (typeof d.service === 'string' && typeof d.id === 'string') all.add(`${d.service}:${d.id}`);
    }
  }
  return all;
}

/**
 * Records who was seen: a note for everyone not known yet, and for one whose name or kind the
 * service now gives differently. Returns those who are new. Nothing is written for the unchanged.
 */
export function meet(journal: string, gen: string, events: JournalEvent[], seen: Participant[]): Participant[] {
  const held = participants(events);
  const fresh: Participant[] = [];
  for (const p of seen) {
    const old = held.get(keyOf(p));
    if (old !== undefined && old.name === p.name && (p.bot === undefined || old.bot === p.bot)) continue;
    // Where they were first met is kept from the first meeting.
    const now = { ...p, ...(old?.met !== undefined ? { met: old.met } : {}) };
    appendEvent(journal, gen, { type: 'note', kind: PARTICIPANT_KIND, data: now });
    held.set(keyOf(p), now);
    if (old === undefined) fresh.push(now);
  }
  for (const p of fresh) suppose(journal, gen, events, p, [...held.values()]);
  return fresh;
}

/**
 * Someone new who bears the name of someone met on another service may be that one. The agent
 * joins nothing by itself: an account is someone's other one only on the owner's word. What it
 * does is suppose, say so, and set one question down for its owner, naming every account it could
 * be. Not within one service: there a service gives each person one account, and five people in
 * a channel may be called Anton.
 */
function suppose(journal: string, gen: string, events: JournalEvent[], p: Participant, everyone: Participant[]): void {
  if (p.bot === true || flat(p.name).length < 3) return;
  const mine = contacts(events).get(keyOf(p));
  const like = everyone.filter((other) => other.service !== p.service && other.bot !== true && flat(other.name) === flat(p.name)
    && !(mine?.same.includes(keyOf(other)) || mine?.key === keyOf(other) || mine?.maybe.includes(keyOf(other)) || mine?.apart.includes(keyOf(other))));
  if (like.length === 0) return;
  wonder(journal, gen, p, like, `they bear the same name, ${p.name}`);
}

/**
 * The same of everyone already met: people of one name on different services, of whom nothing has
 * been supposed or said yet. One question for each name, not for each pair. It is asked of the
 * whole of what was met, at start, and leaves nothing to do the next time: what it supposed is set
 * down, so the same look-alikes are found related. Returns how many questions it set down.
 */
export function supposeAll(journal: string, gen: string, events: JournalEvent[]): number {
  const held = contacts(events);
  const related = (a: Participant, b: Participant): boolean => {
    const [mine, theirs] = [held.get(keyOf(a)), held.get(keyOf(b))];
    if (mine !== undefined && mine === theirs) return true;
    const [x, y] = [mine?.key ?? keyOf(a), theirs?.key ?? keyOf(b)];
    return (mine?.maybe.includes(y) ?? false) || (mine?.apart.includes(y) ?? false) || (theirs?.maybe.includes(x) ?? false) || (theirs?.apart.includes(x) ?? false);
  };
  const byName = new Map<string, Participant[]>();
  for (const p of participants(events).values()) {
    if (p.bot === true || flat(p.name).length < 3) continue;
    byName.set(flat(p.name), [...(byName.get(flat(p.name)) ?? []), p]);
  }
  let asked = 0;
  for (const group of byName.values()) {
    // The pairs on different services that nothing relates yet.
    const pairs = group.flatMap((a, i) => group.slice(i + 1).filter((b) => b.service !== a.service && !related(a, b)).map((b) => [a, b] as const));
    if (pairs.length === 0) continue;
    for (const [a, b] of pairs) appendEvent(journal, gen, { type: 'note', kind: CONTACT_KIND, data: { key: keyOf(a), maybe: keyOf(b), why: `they bear the same name, ${a.name}` } });
    const those = [...new Map(pairs.flat().map((p) => [keyOf(p), p])).values()].map((p) => `${p.name} (${keyOf(p)})`);
    appendEvent(journal, gen, {
      type: 'note', kind: INTENTION_KIND,
      data: { text: `Which of these accounts are the same person? ${those.join(', ')}. They bear the same name on different services, so I think some may be. Until you say, I keep them all apart.`, origin: 'ask' } satisfies IntentionData,
    });
    asked += 1;
  }
  return asked;
}

/** Written once the agent has been set to compare everyone it had met before it supposed anything of accounts. */
export const COMPARED_KIND = 'chat.contacts.compared.v1';

/**
 * A name tells little across services: one gives a full name, another a login. Whether two
 * accounts are one person the agent can often tell from what it knows of them, and nothing else
 * can. So, once in its life, when it has met people on more than one service, it is given the
 * going over of them as a thing to do: its own judgement, set down with `contact` as supposed, and
 * its owner asked. Returns whether it was set down now.
 */
export function compareOnce(journal: string, gen: string, events: JournalEvent[]): boolean {
  if (events.some((e) => e.type === 'note' && e.kind === COMPARED_KIND)) return false;
  const people = [...participants(events).values()].filter((p) => p.bot !== true);
  const services = [...new Set(people.map((p) => p.service))];
  if (services.length < 2) return false;
  appendEvent(journal, gen, { type: 'note', kind: COMPARED_KIND, data: { people: people.length, services } });
  appendEvent(journal, gen, {
    type: 'note', kind: INTENTION_KIND,
    data: {
      text: `Go over everyone I have met (\`contact\` with no name lists them: ${people.length} people on ${services.join(', ')}) and what I know of each, and look for accounts on different services that are one person: `
        + 'a login that fits a name, the same work, the same repositories, what they said of themselves. A name is not a person and a guess joins nothing: for each pair I think is one, '
        + '`contact` with `same_as` and no words sets it down as supposed and asks my owner. When I have gone through them all, this is done.',
      origin: 'own',
    } satisfies IntentionData,
  });
  return true;
}

/** Sets down that `p` may be the same one as each of `like`, and the one question for the owner about it. */
export function wonder(journal: string, gen: string, p: Participant, like: Participant[], why: string): void {
  for (const other of like) appendEvent(journal, gen, { type: 'note', kind: CONTACT_KIND, data: { key: keyOf(p), maybe: keyOf(other), why } });
  const those = like.map((other) => `${other.name} (${keyOf(other)})`).join(like.length > 1 ? ', or ' : '');
  appendEvent(journal, gen, {
    type: 'note', kind: INTENTION_KIND,
    data: { text: `Is ${p.name} (${keyOf(p)}) the same person as ${those}? I think they may be: ${why}. Until you say, I keep them apart.`, origin: 'ask' } satisfies IntentionData,
  });
}

// Contacts. A participant is an account; a contact is whoever is behind it, with what places them
// in the agent's world. Three things are kept of a contact, each of a different standing.
//
// A circle: how they stand to the owner and so to the agent. Family, friends, colleagues, people
// only met in passing, other agents, services. The names are the owner's to choose; nothing here
// knows what a circle is called. A circle changes how far the agent goes with someone, so it is
// the owner's to give: it is recorded with the owner's own words, which must stand in a message
// of theirs. What the agent only supposes is kept apart, and shown as supposed.
//
// Characteristics: a few named things about them, a role, a language, how they like to be
// answered. These the agent sets down itself as it learns them, like any fact, and may be wrong.
//
// Indicators: what the journal itself shows of them, counted with no model asked: how often they
// were heard, when first and last, how often the agent answered them. They cannot be flattered.
// They are asked of the table every heard message is laid out in (body/community.ts).
//
// Several accounts can be one contact, on different services or the same: only on the owner's word.

export const CONTACT_KIND = 'chat.contact.v1';

export interface Contact {
  /** The account this record is kept under: `zulip:7`. */
  key: string;
  /** Other accounts the owner said are the same one. */
  same: string[];
  /** Accounts the agent supposes may be the same one, until the owner says: it joins nothing. */
  maybe: string[];
  /** Accounts the owner said are someone else: never supposed again. */
  apart: string[];
  /** The circle the owner placed them in, with the words it was said in. */
  circle?: string;
  words?: string;
  /** A circle the agent supposes, until the owner says. */
  supposed?: string;
  /** Named characteristics, in the agent's own words. */
  traits: Record<string, string>;
}

/** The most characteristics kept of one contact, and the most characters of a name and of a value. */
const TRAITS_MAX = 12;
const TRAIT_NAME = /^[a-z][a-z0-9 _-]{0,30}$/;
const TRAIT_CHARS = 160;

/** The contacts the journal holds, each under the account it was first kept under; an account the owner joined to another answers as that one. */
export function contacts(events: JournalEvent[]): Map<string, Contact> {
  const all = new Map<string, Contact>();
  const alias = new Map<string, string>();
  const at = (key: string): Contact => {
    const root = alias.get(key) ?? key;
    let c = all.get(root);
    if (c === undefined) all.set(root, c = { key: root, same: [], maybe: [], apart: [], traits: {} });
    return c;
  };
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== CONTACT_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Record<string, unknown>;
    if (typeof d.key !== 'string') continue;
    const c = at(d.key);
    if (typeof d.circle === 'string' && typeof d.words === 'string') { c.circle = d.circle.slice(0, 40); c.words = d.words.slice(0, 300); delete c.supposed; }
    if (typeof d.supposed === 'string' && c.circle === undefined) c.supposed = d.supposed.slice(0, 40);
    if (typeof d.traits === 'object' && d.traits !== null) {
      for (const [name, value] of Object.entries(d.traits as Record<string, unknown>)) {
        if (value === null || value === '') delete c.traits[name];
        else if (typeof value === 'string' && TRAIT_NAME.test(name) && (name in c.traits || Object.keys(c.traits).length < TRAITS_MAX)) c.traits[name] = value.slice(0, TRAIT_CHARS);
      }
    }
    const root = (key: string): string => alias.get(key) ?? key;
    // What the agent supposes of two accounts, and what the owner said against it. Kept under both, so that either answers.
    if (typeof d.maybe === 'string' && root(d.maybe) !== c.key && !c.apart.includes(root(d.maybe)) && !c.maybe.includes(root(d.maybe))) {
      c.maybe.push(root(d.maybe));
      const other = at(d.maybe);
      if (!other.maybe.includes(c.key)) other.maybe.push(c.key);
    }
    if (typeof d.apart === 'string' && root(d.apart) !== c.key) {
      const other = at(d.apart);
      c.maybe = c.maybe.filter((key) => key !== other.key); other.maybe = other.maybe.filter((key) => key !== c.key);
      if (!c.apart.includes(other.key)) c.apart.push(other.key);
      if (!other.apart.includes(c.key)) other.apart.push(c.key);
    }
    if (typeof d.same === 'string' && d.same !== c.key && !c.same.includes(d.same)) {
      // The other account's own record, if it had one, is folded into this one.
      const other = all.get(d.same);
      if (other !== undefined) {
        c.traits = { ...other.traits, ...c.traits };
        c.circle ??= other.circle; c.words ??= other.words;
        if (c.circle === undefined) c.supposed ??= other.supposed;
        for (const key of other.same) { alias.set(key, c.key); c.same.push(key); }
        c.maybe.push(...other.maybe.filter((key) => key !== c.key && !c.maybe.includes(key)));
        c.apart.push(...other.apart.filter((key) => !c.apart.includes(key)));
        all.delete(d.same);
      }
      alias.set(d.same, c.key);
      c.same.push(d.same);
      // Settled: no longer a supposition, here or in anyone who supposed it of the account now joined.
      for (const any of all.values()) {
        any.maybe = [...new Set(any.maybe.map((key) => (key === d.same ? c.key : key)))].filter((key) => key !== any.key && !any.apart.includes(key));
        any.apart = [...new Set(any.apart.map((key) => (key === d.same ? c.key : key)))];
      }
    }
  }
  // By every account that answers as it.
  for (const [key, root] of alias) { const c = all.get(root); if (c !== undefined) all.set(key, c); }
  return all;
}

/** The owner's message that holds `words`, spaces and case aside; null when none does. A circle is the owner's to give, and is recorded only in the words it was given with. */
export function ownerSays(events: JournalEvent[], words: string): JournalEvent | null {
  // Only what the owner wrote themselves, as words of their own: what others said beside it in a chat is not theirs (brain/owned.ts).
  return events.findLast((e) => e.type === 'stimulus' && standsIn(ownWords(e), words)) ?? null;
}

/**
 * A name as it is shown beside what the agent knows of its bearer. Anyone chooses their own name,
 * and what stands in brackets after it here is the agent's knowledge and its owner's word: so a
 * name is shown on one line and with no brackets of its own, which could be read as that.
 */
export const shownName = (name: string): string => name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/[()[\]{}]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'someone';

/** Beside what was said to the agent in a direct conversation. */
const ALONE = '[told to you alone]';
/** The most facts shown of one participant, and the most characters of each. */
const FACTS_EACH = 4;
const FACT_CHARS = 240;

const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
/** Whether a fact set down about a name alone could be about someone called `name`: the name, or its first word, spaces and case aside. */
function fits(about: string, name: string): boolean {
  const [said, whole] = [flat(about), flat(name)];
  const first = whole.split(' ')[0] ?? '';
  return whole.length >= 3 && said.length >= 3 && (said === whole || said === first || whole.startsWith(`${said} `) || said.startsWith(`${whole} `));
}

/**
 * The facts about this participant. A name is not a person: five people in one channel may be
 * called Anton. A fact that says who it is about (`who`, the service and the id) is theirs and
 * nobody else's, whatever anyone is called. A fact about a name alone is given to someone of that
 * name only while nobody else the agent has met bears it (`others`: everyone else met); once two
 * do, it is given to both and said to be unsure (`unsure`), for the agent to settle.
 */
export function knownOf(facts: Fact[], p: Participant, same: string[] = [], others: Participant[] = []): { fact: Fact; unsure: boolean }[] {
  const mine = [keyOf(p), ...same];
  return facts.flatMap((f) => {
    if (f.who !== undefined) return mine.includes(f.who) ? [{ fact: f, unsure: false }] : [];
    if (!fits(f.about ?? '', p.name)) return [];
    return [{ fact: f, unsure: others.some((other) => !mine.includes(keyOf(other)) && fits(f.about ?? '', other.name)) }];
  });
}

/** A fact as it is shown of the one it is about; `alone` holds the events said in a direct conversation. */
function factLine(f: Fact, unsure: boolean, alone: ReadonlySet<string>): string {
  return `${f.mark} [${f.source}]${f.alone === true || alone.has(f.episode) ? ` ${ALONE}` : ''}${unsure ? ` [about someone called ${f.about}; others bear that name, so this may not be them]` : ''} ${f.text.replace(/\s+/g, ' ').slice(0, FACT_CHARS)}`;
}

/** Everything that is known of one participant, a line each, the newest first: what their card holds the end of. */
export function allKnownOf(events: JournalEvent[], p: Participant, facts: Fact[], direct: (ids: string[]) => ReadonlySet<string>): string[] {
  const of = knownOf(facts, p, contacts(events).get(keyOf(p))?.same ?? [], [...participants(events).values()]).filter(({ fact: f }) => f.suspect === undefined);
  const alone = direct(of.map(({ fact: f }) => f.episode));
  return of.reverse().map(({ fact: f, unsure }) => `${f.manner === true ? 'how you talk with each other: ' : ''}${factLine(f, unsure, alone)}`);
}

/**
 * Who is speaking, for the end of a stimulus: each participant with what kind they are and what
 * the agent knows of them. `fresh` are those met in this very message. `direct` says which events were said in a direct
 * conversation: what a fact rests on may have been told to the agent alone, and the card is read in channels too. Where it
 * was said is looked up and not left to the one who wrote the fact down.
 */
export function whoLines(events: JournalEvent[], speakers: Participant[], fresh: Participant[] = [], community?: Pick<Community, 'indicators'> & Partial<Pick<Community, 'standing'>>, facts: Fact[] = known(standing(events)).facts, direct: (ids: string[]) => ReadonlySet<string> = () => new Set()): string {
  if (speakers.length === 0) return '';
  const held = contacts(events);
  const everyone = [...participants(events).values()];
  const rows = speakers.map((p) => {
    const kind = p.bot === true ? 'a bot' : p.bot === false ? 'not a bot, by the service' : 'kind not known';
    const all = knownOf(facts, p, held.get(keyOf(p))?.same ?? [], everyone);
    // How the two talk is always shown, and takes no room from what is known of them; one that reads as an instruction is held back, as any fact is.
    const manner = all.findLast(({ fact: f }) => f.manner === true && f.suspect === undefined)?.fact;
    const plain = all.filter(({ fact: f }) => f.manner !== true && f.suspect === undefined);
    const of = plain.slice(-FACTS_EACH);
    const alone = direct([...(manner === undefined ? [] : [manner]), ...of.map(({ fact: f }) => f)].map((f) => f.episode));
    const aside = (f: Fact): string => (f.alone === true || alone.has(f.episode) ? ` ${ALONE}` : '');
    const first = fresh.some((f) => keyOf(f) === keyOf(p));
    const c = held.get(keyOf(p));
    const circle = c?.circle !== undefined ? `, ${c.circle}, by your owner's word` : c?.supposed !== undefined ? `, ${c.supposed}, as you suppose` : ', in no circle yet';
    const seen = community?.indicators([keyOf(p), ...(c?.same ?? [])]) ?? { heard: 0, first: null, last: null, before: null, answered: 0 };
    const stand = community?.standing?.([keyOf(p), ...(c?.same ?? [])]) ?? null;
    const count = seen.heard === 0 ? '' : `; heard ${seen.heard} ${seen.heard === 1 ? 'time' : 'times'} since ${seen.first!.slice(0, 10)}${seen.before === null ? '' : `, before now last on ${seen.before.slice(0, 10)}`}, answered ${seen.answered}`
      + (stand === null ? '' : `; tie ${stand.tie} of 100 (${tieWord(stand.tie)}), importance ${stand.importance} of 100`);
    const traits = Object.entries(c?.traits ?? {}).map(([name, value]) => `${name}: ${value}`).join('; ');
    const maybe = (c?.maybe ?? []).map((key) => `${shownName(everyone.find((other) => keyOf(other) === key)?.name ?? '')} (${key})`.trim());
    const what = [maybe.length === 0 ? '' : `may be the same one as ${maybe.join(' or ')}, as you suppose: your owner has not said, so nothing of one is the other's yet`, manner === undefined ? '' : `how you talk with each other${aside(manner)}: ${manner.text.replace(/\s+/g, ' ')} (${manner.mark})`, traits, ...of.map(({ fact: f, unsure }) => factLine(f, unsure, alone)), plain.length > of.length ? `${plain.length - of.length} more ${plain.length - of.length === 1 ? 'thing' : 'things'} you know of them: \`contact\` with who they are and nothing else shows all` : ''].filter((part) => part !== '').join(' · ');
    return `- ${shownName(p.name)} (${keyOf(p)}, ${kind}${circle}${count}): ${what !== '' ? what : first ? 'you have not met them before' : 'you have set nothing down about them yet'}`;
  });
  return `${WHO_SPEAKS}\n` + rows.join('\n')
    + (rows.some((row) => row.includes(ALONE)) ? `\nWhat is marked ${ALONE} was said in a direct conversation. Say none of it, nor that you know it, where others read along, unless whoever told you has said it there themselves.` : '')
    + '\nWhen one of them says who they are, what they work on or answer for, or how they want to be dealt with, or when a way of talking has become yours and theirs, set it down: a lasting characteristic with `contact`, anything else with `know`, naming them with who they are, as above: Name (service:id). It is here the next time they speak. '
    + 'When you come to think one of them is the same person as an account you know elsewhere, do not treat them as one: `contact` with `same_as` and no words sets down what you suppose and the question for your owner. A circle is your owner\'s to give; how far you go with someone follows the circle they are in, and with someone in none you are helpful and ' + OWNER_WORD + '.';
}

/** How many members of a place are named when the agent first hears from it; the rest are counted. */
const ROSTER_SHOWN = 12;
/** The most newcomers one place has circles supposed for: a channel of hundreds is not a list of people the agent deals with. */
const SUPPOSED_MAX = 40;

/**
 * The agent hears from a place for the first time, or was added to it. Everyone the service says
 * is there is recorded, and the place is. Then the circles go on being formed: of those who are
 * in none, a bot is supposed a service, and a person is supposed to be what most of the people
 * already placed there are, when at least two of them agree. A supposed circle opens nothing; it
 * is what the agent asks its owner about, in one question set down for them, so that being added
 * somewhere ends with the owner saying who these people are and not with a list nobody looked at.
 * Returns what the agent is told. Empty for a place it has heard from before.
 */
export function enter(journal: string, gen: string, events: JournalEvent[], service: string, place: { id: string; name: string }, members: Participant[] | null): string {
  if (places(events).has(`${service}:${place.id}`)) return '';
  appendEvent(journal, gen, { type: 'note', kind: PLACE_KIND, data: { service, id: place.id, name: place.name, members: members?.length ?? null } });
  if (members === null || members.length === 0) return `This is the first you hear from ${place.name}.`;
  meet(journal, gen, events, members.map((m) => ({ ...m, met: place.name })));
  const named = members.slice(0, ROSTER_SHOWN).map((m) => `${shownName(m.name)} (${keyOf(m)}${m.bot === true ? ', a bot' : ''})`).join(', ');
  const roster = `This is the first you hear from ${place.name}. There with you: ${named}${members.length > ROSTER_SHOWN ? `, and ${members.length - ROSTER_SHOWN} more` : ''}.`;

  const held = contacts(events);
  const tally = new Map<string, number>();
  for (const m of members) { const circle = held.get(keyOf(m))?.circle; if (circle !== undefined) tally.set(circle, (tally.get(circle) ?? 0) + 1); }
  const placed = [...tally.values()].reduce((sum, n) => sum + n, 0);
  const [most, count] = [...tally].sort((x, y) => y[1] - x[1])[0] ?? ['', 0];
  const likely = count >= 2 && count * 2 > placed ? most : null;
  const unplaced = members.filter((m) => { const c = held.get(keyOf(m)); return c?.circle === undefined && c?.supposed === undefined; });
  const supposed: Participant[] = [], unknown: Participant[] = [];
  for (const m of unplaced.slice(0, SUPPOSED_MAX)) {
    const circle = m.bot === true ? 'service' : likely;
    if (circle === null) { unknown.push(m); continue; }
    appendEvent(journal, gen, { type: 'note', kind: CONTACT_KIND, data: { key: keyOf(m), supposed: circle, why: m.bot === true ? 'the service says it is a bot' : `${count} of the ${placed} people already placed in ${place.name} are ${circle}` } });
    if (m.bot !== true) supposed.push(m);
  }
  if (supposed.length + unknown.length === 0) return roster;
  const names = (list: Participant[]): string => list.slice(0, ROSTER_SHOWN).map((m) => shownName(m.name)).join(', ') + (list.length > ROSTER_SHOWN ? ` and ${list.length - ROSTER_SHOWN} more` : '');
  const ask = `Who are the people I met in ${place.name} on ${service}, to you? `
    + (supposed.length > 0 ? `I suppose ${names(supposed)} ${supposed.length === 1 ? 'is' : 'are'} ${likely}, as most of those there you placed are. ` : '')
    + (unknown.length > 0 ? `I have nothing to go on for ${names(unknown)}.` : '');
  appendEvent(journal, gen, { type: 'note', kind: INTENTION_KIND, data: { text: ask.trim(), origin: 'ask' } satisfies IntentionData });
  return `${roster} ${supposed.length > 0 ? `Of those new to you, ${names(supposed)} ${supposed.length === 1 ? 'is' : 'are'} supposed ${likely} for now, as most there are. ` : ''}`
    + `${unknown.length > 0 ? `For ${names(unknown)} there is nothing to go on yet. ` : ''}`
    + 'A question for your owner about them is set down and stands in what waits for an answer: put it to them once, in plain words with its mark in the call\'s marks, and record what they say with `contact` and their own words. '
    + 'Until then a supposed circle opens nothing, and with all of them you are helpful and ' + OWNER_WORD + '.';
}
