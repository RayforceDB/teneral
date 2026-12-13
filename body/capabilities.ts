// What an individual may be without. A capability is the unit a recipe turns on or off
// (docs/plans/2026-12-13-recipes-design.md): its tools and its paragraphs of the prompt go
// together, so that an individual without it is not told of what it cannot do.
//
// A tool is named here by its name and nowhere marked in its own definition: an individual adds
// tools of its own to its body, and the species' list must not collide with them.

export interface Capability {
  /** The tools that are this capability's, by name. */
  tools: readonly string[];
}

export const CAPABILITIES: Readonly<Record<string, Capability>> = {
  // Rewriting its own code, taking the species, and the measures it mends itself by.
  'self-change': { tools: ['mutate', 'update', 'measure'] },
  // Everything that runs a program: each of these can do what `bash` can.
  commands: { tools: ['bash', 'jobs', 'script', 'subagent'] },
  // Taking, dropping, writing and offering kits. The kits an individual is born with need none of it.
  kits: { tools: ['kit'] },
  skills: { tools: ['skill', 'skill_search', 'skill_show', 'skill_outcome'] },
  // Writing to other agents through the inbox.
  peers: { tools: ['send'] },
};

/** What every individual has, whatever its kind: files of its own, memory, people, intentions and work. */
export const CORE: readonly string[] = [
  'read', 'write', 'edit', 'look',
  'recall', 'open', 'timeline', 'events', 'about', 'know', 'forget', 'outdated', 'lesson',
  'work', 'intend', 'schedule', 'done', 'allowed',
  'chat_reply', 'chat_lookup', 'chat_send', 'chat_history', 'contact', 'chat_react', 'chat_edit', 'chat_places', 'chat_attention', 'chat_fetch', 'community',
];

/**
 * A kind of individual. An open kind has everything but what is off, what the species adds later
 * and what the individual gives itself included. A closed kind has the core and what is not off,
 * and nothing else.
 */
export interface Kind { closed: boolean; off: ReadonlySet<string> }

/** The individual born of no recipe: everything. */
export const ORDINARY: Kind = { closed: false, off: new Set() };

const ownerOf = (tool: string): string | undefined => Object.keys(CAPABILITIES).find((name) => CAPABILITIES[name]!.tools.includes(tool));

/** Whether a kind has the capability of this name. One the species does not know is had by an open kind only. */
export function has(kind: Kind, capability: string): boolean {
  return capability in CAPABILITIES ? !kind.off.has(capability) : !kind.closed;
}

/** The tools of `tools` that a kind has, in their order. */
export function having<T extends { spec: { name: string } }>(tools: readonly T[], kind: Kind): T[] {
  return tools.filter((tool) => {
    const capability = ownerOf(tool.spec.name);
    if (capability !== undefined) return !kind.off.has(capability);
    return CORE.includes(tool.spec.name) || !kind.closed;
  });
}

const OPENS = /^<!-- capability: ([a-z][a-z0-9-]*) -->$/;
const CLOSES = '<!-- /capability -->';

/**
 * The prompt of a kind: `text` without the lines that mark its blocks, and without the blocks of
 * what the kind lacks, each with the blank line after it. For an ordinary individual only the
 * mark lines go, whatever state they are in: its prompt is its own to edit, and a turn cannot run
 * without one. A kind that lacks anything is the species' own text, and marks that do not pair
 * there are a fault that is told, not guessed round.
 */
export function assembled(text: string, kind: Kind): string {
  const strict = kind.closed || kind.off.size > 0;
  const out: string[] = [];
  let inside: string | null = null, skipping = false, afterDropped = false;
  for (const line of text.split('\n')) {
    const opens = OPENS.exec(line);
    if (opens !== null) {
      if (inside !== null && strict) throw new Error(`the prompt's block of ${opens[1]} opens inside the block of ${inside}`);
      inside = opens[1]!;
      skipping = !has(kind, inside);
      continue;
    }
    if (line === CLOSES) {
      afterDropped = skipping;
      inside = null; skipping = false;
      continue;
    }
    if (skipping) continue;
    if (afterDropped) { afterDropped = false; if (line === '') continue; }
    out.push(line);
  }
  if (inside !== null && strict) throw new Error(`the prompt's block of ${inside} is not closed`);
  return out.join('\n');
}
