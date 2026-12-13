# Recipes, step 1: capabilities — implementation plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Give the species one place that says which capability a tool and a paragraph of the prompt belong to, and assemble the prompt and the hands from it, while every living individual gets the same request as before, byte for byte.

**Architecture:** A new pure module, `body/capabilities.ts`, names the capabilities and filters tools and prompt text for a *kind* of individual. `brain/prompt.md` stays one file; whole paragraphs of a capability are fenced by comment lines the assembly removes. `body/main.ts` asks the module once for the prompt and once for the hands, and every consumer takes them from there. The only kind that exists after this step is the ordinary one, which has everything. Design: `docs/plans/2026-12-13-recipes-design.md`.

**Tech stack:** Bun, TypeScript, `bun test`, `bun run check` (tsc).

**Not in this step:** recipes themselves, wakes by capability, the stem's refusal of mutations, any change to the words of the prompt. Wakes are left out on purpose: they live in `brain/agenda.ts`, `brain/measures.ts` and `heart/coordinator.ts`, which Kocia and Morsel both changed, and nothing turns a wake off until a recipe exists.

**What must not happen:** a conflict in a living individual's lineage that we could have avoided. Kocia added a tool to the `TOOLS` line of `body/tools.ts` and rewrote `body/main.ts` lines 222-250 and the imports at 38-41; Morsel changed the import at line 54 and `turn()` at 587-630 and 985, and added a paragraph after line 28 of `brain/prompt.md`. Touch none of those lines.

---

### Task 0: A place to work

The checkout at `/home/hetoku/data/work/teneral` is also an install. Do not run `git worktree prune` there.

```bash
git clone git@github.com:RayforceDB/teneral.git /home/hetoku/data/work/teneral-recipes
cd /home/hetoku/data/work/teneral-recipes && git checkout -b recipes/capabilities origin/main && bun install
bun run check && bun test test/body test/brain 2>&1 | tail -3
```

Expected: the type check is silent and the tests pass. Write the numbers of passing tests down: they are compared at the end.

---

### Task 1: Which tools a kind of individual has

**Files:**
- Create: `body/capabilities.ts`
- Test: `test/body/capabilities.test.ts`

**Step 1: Write the failing test**

```ts
import { expect, test } from 'bun:test';
import { CAPABILITIES, CORE, ORDINARY, having, type Kind } from '../../body/capabilities';

const tools = (...names: string[]) => names.map((name) => ({ spec: { name } }));
const names = (list: { spec: { name: string } }[]) => list.map((t) => t.spec.name);

test('an ordinary individual has every tool, in the order given, one it gave itself included', () => {
  const all = tools('read', 'bash', 'mutate', 'withdraw_reminder', 'kit', 'script');
  expect(having(all, ORDINARY)).toEqual(all);
});

test('an open kind lacks the tools of what is off and keeps a tool nobody named', () => {
  const steady: Kind = { closed: false, off: new Set(['self-change']) };
  expect(names(having(tools('read', 'bash', 'mutate', 'update', 'measure', 'withdraw_reminder'), steady))).toEqual(['read', 'bash', 'withdraw_reminder']);
});

test('a closed kind has the core and what is on, and no tool nobody named', () => {
  const tutor: Kind = { closed: true, off: new Set(Object.keys(CAPABILITIES)) };
  expect(names(having(tools('read', 'chat_reply', 'bash', 'script', 'kit', 'mutate', 'withdraw_reminder'), tutor))).toEqual(['read', 'chat_reply']);
});

test('no tool is named twice, by two capabilities or by one and the core', () => {
  const named = [...CORE, ...Object.values(CAPABILITIES).flatMap((c) => c.tools)];
  expect(named.filter((name, i) => named.indexOf(name) !== i)).toEqual([]);
});
```

**Step 2: Run it**

Run: `bun test test/body/capabilities.test.ts`
Expected: FAIL, the module does not exist.

**Step 3: Write the module**

```ts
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
```

**Step 4: Run it**

Run: `bun test test/body/capabilities.test.ts && bun run check`
Expected: 4 pass, type check silent.

**Step 5: Commit**

```bash
git add body/capabilities.ts test/body/capabilities.test.ts
git commit -m "Name the capabilities an individual may be without, and the tools of each"
```

---

### Task 2: The prompt of a kind of individual

**Files:**
- Modify: `body/capabilities.ts` (append)
- Test: `test/body/capabilities.test.ts` (append)

A block is whole paragraphs between two lines:

    <!-- capability: commands -->
    `bash` has no deadline. ...
    <!-- /capability -->

**Step 1: Write the failing tests**

```ts
import { assembled } from '../../body/capabilities';

const marked = ['A', '', '<!-- capability: commands -->', 'B', '', 'B2', '<!-- /capability -->', '', 'C', ''].join('\n');

test('for an ordinary individual the marks vanish and nothing else changes', () => {
  expect(assembled(marked, ORDINARY)).toBe('A\n\nB\n\nB2\n\nC\n');
});

test('a block of what is off goes with the blank line after it', () => {
  expect(assembled(marked, { closed: false, off: new Set(['commands']) })).toBe('A\n\nC\n');
});

test('an ordinary individual that broke its marks still has a prompt', () => {
  // Its prompt is its own to edit, and a turn cannot run without one.
  expect(assembled('A\n<!-- capability: commands -->\nB', ORDINARY)).toBe('A\nB');
});

test('a kind with something off refuses marks that do not pair', () => {
  const steady = { closed: false, off: new Set(['self-change']) };
  expect(() => assembled('A\n<!-- capability: commands -->\nB', steady)).toThrow('is not closed');
  expect(() => assembled('<!-- capability: commands -->\n<!-- capability: kits -->\n<!-- /capability -->', steady)).toThrow('opens inside');
});

test('a block of a capability the species does not know is kept by an open kind and dropped by a closed one', () => {
  const text = 'A\n\n<!-- capability: telepathy -->\nB\n<!-- /capability -->\n\nC';
  expect(assembled(text, { closed: false, off: new Set(['kits']) })).toBe('A\n\nB\n\nC');
  expect(assembled(text, { closed: true, off: new Set() })).toBe('A\n\nC');
});
```

**Step 2: Run them**

Run: `bun test test/body/capabilities.test.ts`
Expected: FAIL, `assembled` is not exported.

**Step 3: Append to `body/capabilities.ts`**

```ts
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
```

**Step 4: Run them**

Run: `bun test test/body/capabilities.test.ts && bun run check`
Expected: 9 pass.

**Step 5: Commit**

```bash
git add body/capabilities.ts test/body/capabilities.test.ts
git commit -m "Assemble the prompt of a kind from the blocks its capabilities own"
```

---

### Task 3: Mark the prompt

**Files:**
- Modify: `brain/prompt.md` (add lines only)
- Test: `test/brain/prompt.test.ts` (append)

Only paragraphs that speak of one capability and nothing else are marked now. Add these six lines and change no other character:

| Before the line that begins | Add |
|---|---|
| `## Changing yourself` | `<!-- capability: self-change -->` |
| the blank line after the paragraph beginning `` `brain/manual.md` holds what a change may touch `` | `<!-- /capability -->` (directly under that paragraph) |
| `` `bash` has no deadline. `` | `<!-- capability: commands -->`, and `<!-- /capability -->` directly under the paragraph |
| `` `subagent` starts a worker of your own `` | `<!-- capability: commands -->`, and `<!-- /capability -->` directly under the paragraph beginning `Where you have a worker of another kind` |
| `Finding what you lack is your work` | `<!-- capability: kits -->`, and `<!-- /capability -->` directly under the paragraph beginning `What a kit tells you of one thing` |

A mark line stands directly above the first line of its block and directly below the last, with the blank lines left where they were.

**Step 1: Write the failing test** (append to `test/brain/prompt.test.ts`)

```ts
import { CAPABILITIES, ORDINARY, assembled } from '../../body/capabilities';

test('the prompt of an ordinary individual is the file without its mark lines, and each block is of a known capability', () => {
  const marks = core.split('\n').filter((line) => line.startsWith('<!--'));
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) expect(mark === '<!-- /capability -->' || Object.keys(CAPABILITIES).some((name) => mark === `<!-- capability: ${name} -->`), mark).toBe(true);
  expect(assembled(core, ORDINARY)).toBe(core.split('\n').filter((line) => !line.startsWith('<!--')).join('\n'));
});

test('the prompt of an individual that lacks a capability names none of that capability\'s tools in the blocks that were its own', () => {
  // The sentences that still name them lie in paragraphs that speak of two things at once: those are untangled one at a time, each with the owner's word.
  const without = assembled(core, { closed: false, off: new Set(['self-change', 'commands', 'kits']) });
  expect(without).not.toContain('## Changing yourself');
  expect(without).not.toContain('`bash` has no deadline');
  expect(without).not.toContain('`subagent` starts a worker');
  expect(without).not.toContain('teneral-kits');
  expect(without).toContain('## Memory and continuing work');
});
```

**Step 2: Run it**

Run: `bun test test/brain/prompt.test.ts`
Expected: the two new tests FAIL (`marks.length` is 0).

**Step 3: Add the mark lines** as the table says.

**Step 4: Run, and prove nothing else moved**

```bash
bun test test/brain/prompt.test.ts
git diff origin/main -- brain/prompt.md | grep '^[+-]' | grep -v '^+++\|^---' | grep -v '^+<!-- '
```

Expected: all tests pass; the second command prints nothing (every changed line is an added mark).

**Step 5: Commit**

```bash
git add brain/prompt.md test/brain/prompt.test.ts
git commit -m "Mark the prompt's paragraphs that belong to one capability"
```

---

### Task 4: One prompt and one list of hands in the body

**Files:**
- Modify: `body/main.ts` — lines 140, 160, 180-188, 260, 680, 839, 1013 of `origin/main` at 528b409, and one new import line

`body/main.ts` is a script with no tests of its own; it is held by the type check, the whole suite and the smoke gate.

**Step 1: The import.** Add one line as the first `import` of the file. Not beside the import of `./tools` (line 40, between the lines Kocia changed, 38-41) and not at the end of the imports (Morsel changed the import of `./chat-tools`, line 54, and the last import is line 55).

```ts
import { ORDINARY, assembled, having } from './capabilities';
```

**Step 2: The kind and the prompt.** Line 140 becomes two lines:

```ts
/** What kind of individual this is. Until an individual can be born of a recipe there is one kind (body/capabilities.ts). */
const kind = ORDINARY;
const corePrompt = assembled(readFileSync(join(import.meta.dir, '..', 'brain', 'prompt.md'), 'utf8'), kind);
```

Lines 173 and 242 use `corePrompt` and stay as they are.

**Step 3: The base tools.** Directly above the comment `// Workers use only the base tools` (line 158) add:

```ts
/** The species' tools this kind has. Everything that advertises or hands out tools takes them from here. */
const baseTools = having(TOOLS, kind);
```

and replace `TOOLS` by `baseTools` in exactly four places: `tools: TOOLS, id,` (line 160), `specs: TOOLS.map((t) => t.spec)` (680), `specs: TOOLS.map(t => t.spec)` (839), `JSON.stringify(TOOLS.map((t) => t.spec))` (1013).

**Step 4: The agent's own tools.** Lines 180-188 become:

```ts
// The tool that takes kits is held by itself: the kits an individual is born with are taken with it at the start, whether or not taking kits is among its hands.
const primal = primalOf(process.env.TENERAL_PRIMAL);
const kitsHand = kitTool(kitsDir, { ...(process.env.TENERAL_KITS_REPOSITORY ? { repository: process.env.TENERAL_KITS_REPOSITORY } : {}), changed: () => readKits(), primal });
// Taking what the species brings into the workspace (body/update-tool.ts): the agent's own, and no worker's or script's.
const coreTools: Tool[] = having([...baseTools, ...SKILL_TOOLS, subagentTool(subagents), kitsHand, updateTool()], kind);
// What a script may call is said by each tool itself (body/script.ts), of the tools this kind has.
// A kit's tools come after and are not a script's to call: nobody looks at each call of a script.
const ownTools: Tool[] = having([...coreTools, scriptTool(coreTools)], kind);
```

Keep the existing comment lines that still hold. The order of the list is the order it had: `TOOLS`, the skills' tools, `subagent`, `kit`, `update`, `script`.

**Step 5: Primal kits.** In line 260 replace `coreTools.find((tool) => tool.spec.name === 'kit')!.run(` by `kitsHand.run(`.

**Step 6: Check**

```bash
bun run check && bun test 2>&1 | tail -3
grep -n "TOOLS" body/main.ts
```

Expected: silent type check; the same number of passing tests as in Task 0 plus the new ones; `grep` shows `TOOLS` only in the import, in `having(TOOLS, kind)`, and in names such as `SKILL_TOOLS`.

**Step 7: The request is the same.** Run in the clone:

```bash
cat > /tmp/same.ts <<'EOF'
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { TOOLS } from './body/tools';
import { ORDINARY, assembled, having } from './body/capabilities';
const before = execSync('git show origin/main:brain/prompt.md').toString();
const now = assembled(readFileSync('brain/prompt.md', 'utf8'), ORDINARY);
console.log('prompt', before.trimEnd() === now.trimEnd() ? 'same' : 'DIFFERENT');
console.log('tools', JSON.stringify(having(TOOLS, ORDINARY).map((t) => t.spec)) === JSON.stringify(TOOLS.map((t) => t.spec)) ? 'same' : 'DIFFERENT');
EOF
cp /tmp/same.ts ./same.ts && bun same.ts; rm same.ts
```

Expected: `prompt same`, `tools same`.

**Step 8: Commit**

```bash
git add body/main.ts
git commit -m "Take the prompt and the hands of the body from its kind"
```

---

### Task 5: Tell the individual what the marks are

**Files:**
- Modify: `brain/manual.md`

Add as a paragraph at the end of the section `## Where the prompt's rules are in the code` (the last section of the file):

```markdown
The lines `<!-- capability: … -->` and `<!-- /capability -->` in `brain/prompt.md` fence the paragraphs that belong to one capability (`body/capabilities.ts`). You are sent the prompt without those lines and with every block in it; an individual born without a capability is sent it without that block. Leave the lines where they are when you edit around them: the species moves them, and a line you removed comes back as a conflict at your next update. A paragraph of your own goes outside the blocks unless it is about that capability alone.
```

Run: `bun test test/brain` — expected: pass. Commit:

```bash
git add brain/manual.md && git commit -m "Say in the manual what the prompt's capability marks are"
```

---

### Task 6: Try it on the living lineages

Nothing in a running install is changed: each lineage is read out as a bundle and merged in a clone apart.

```bash
cd /home/hetoku/data/work && for who in kocia morsel; do
  ssh hetzner "docker exec teneral-$who git -C /teneral bundle create - origin/main..lineage/local" > /tmp/$who.bundle
  git clone -q teneral-recipes trial-$who && cd trial-$who
  git fetch -q /tmp/$who.bundle lineage/local:lineage-$who && git checkout -q lineage-$who
  git merge --no-edit origin/recipes/capabilities; echo "== $who: merge exit $?"
  bun install >/dev/null && bun run check; echo "== $who: check exit $?"
  bun test test/body test/brain test/heart 2>&1 | tail -3
  cd ..
done
```

(If `origin/main..lineage/local` is refused because the container's `origin/main` is older than 528b409, bundle `lineage/local` whole.)

Expected: both merges exit 0 with no conflict, both type checks exit 0, the tests pass as they do in each lineage before the merge (run them on `lineage-$who` before merging to know that number).

If a merge conflicts: do not resolve it in the trial and move on. Change the species' side so that it no longer touches the conflicting lines, repeat Task 4 Step 6-7 and this task. The individual is not asked to resolve what we could avoid.

Then, in each trial clone, check the individual still has its own:

```bash
cd trial-kocia && bun -e "import {TOOLS} from './body/tools'; import {ORDINARY,having} from './body/capabilities'; console.log(having(TOOLS,ORDINARY).some(t=>t.spec.name==='withdraw_reminder'))"   # true
cd ../trial-morsel && bun -e "import {readFileSync} from 'fs'; import {ORDINARY,assembled} from './body/capabilities'; console.log(assembled(readFileSync('brain/prompt.md','utf8'),ORDINARY).includes('Deliver owed results before other work'))"   # true
```

Remove the trial clones and bundles when done.

---

### Task 7: Offer it and roll it out

1. Push `recipes/capabilities` and open a pull request. Its body states: no behaviour changes; the proof of Task 3 Step 4 and Task 4 Step 7 with their output; the result of both trial merges.
2. Wait for the owner's explicit word to merge. Verify the merge as its own step before any cleanup.
3. Roll out to one individual at a time by the usual procedure (`/update take`, check, approve). Before each, note its daily measures; a day after, compare them and say what moved.
4. Live with it for a few days before step 2 of recipes is begun.

---

## What is left for the next steps

- Paragraphs of the prompt that speak of two capabilities at once, to be untangled one pull request each, shown before and after: line 1 ("improves itself by rewriting its own code"), line 5 ("Change your code when it serves, take the equipment you need"), lines 36 and 43 (the candidate checkout and what is yours to change), line 75 (`[stem]`), line 79 ("what in yourself to make better"), line 81 (skills and kits in one paragraph), line 87 (`script`), line 97.
- `HANDS` in `body/driver-own.ts` names `bash` for subagents; it is reached only through `subagent`, which is of `commands`, so nothing leaks, but it should read the kind when recipes exist.
- A kit may register a tool under the name of one a kind lacks: the collision list is the agent's own tools (`body/main.ts` line 229). Closed kinds take no kits of their own, so this waits for step 2.
- Wakes by capability, with a trial merge on `brain/agenda.ts`, `brain/measures.ts`, `heart/coordinator.ts`.
