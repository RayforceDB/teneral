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
