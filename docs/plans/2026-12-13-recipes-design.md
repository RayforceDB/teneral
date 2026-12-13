# Recipes: what an individual is born as

A design, agreed with the owner on 2026-12-13. Nothing here is built yet. One point is still
open and is marked so.

## Why

Every individual is born the same: one birth letter, one prompt, one set of hands, the same kits,
and the ability to change its own code. A service built on agents needs individuals that differ
from that at birth. The first is a language tutor, one individual for each learner, which talks
to a stranger and must not run commands or change itself. The second, the owner's own example, is
an individual that differs from an ordinary one only in not rewriting itself, and spends no time
on it.

Self-change earns its place in the species: of 201 merges into `main` in the 30 days to
2026-12-13, 36 were offers from individuals. It does not earn a place in every individual: 27 of
those 36 came from one of them, updates cost about five requests each because they go the way of
a mutation, and individuals drift apart. So self-change becomes what a few individuals have, the
scouts, and the rest take what the species merges.

Where an individual is defined today is spread over `BIRTH.md`, `brain/prompt.md`,
`species/primal.json`, `body/tools.ts` and `.env`, and nothing names a kind of individual.

## What a recipe is

A directory with a description, a birth letter, and a paragraph of prompt of its own:

    { "name": "tutor",
      "with": [],
      "kits": ["tutor"],
      "serves": "tutor" }

    { "name": "steady", "without": ["self-change"] }

- `with` or `without`, never both. `without` is open: everything but what is named, and what the
  species adds later comes by itself. `with` is closed: the core and what is named, and nothing
  the species adds later arrives until the recipe says so. An individual that talks to strangers
  is closed.
- `kits`: kits it is born with, pinned as the primal kits are.
- `serves`: the chat service whose speaker is the person this individual lives for.
- No model and no provider: those stay the installation's.
- Later, for the tutor (`2026-12-13-tutor-design.md`): how often the individual wakes by itself and
  how large a request it carries. An ordinary individual makes hundreds of requests a day of some
  hundred thousand tokens each; a tutor must be two orders quieter.
- No recipe is today's individual: every capability, the species' letter, the primal kits.

A recipe acts at birth and its limits are held for life. It is not a configuration that is
swapped: an individual has one life, and makes its own soul, memory and kits from there.

A recipe says only what makes one kind of individual differ from another at birth. connectome-host's
recipe type grew to 3900 lines by taking every setting anyone needed; this one must not.

## Capabilities

A capability is the unit a recipe turns on or off: its tools, its paragraphs of the prompt and its
wakes, declared in one place, so that an individual without it is neither told of it nor woken for
it.

- The core is what every individual has and no recipe names: memory, speaking with people,
  intentions, work and schedule.
- Every other tool belongs to a capability. Which, is said in one new file by the tool's name;
  the definitions of the tools and the line that lists them (`TOOLS`, body/tools.ts) are not
  rewritten. Kocia has added a tool of her own to that line.
- A tool no capability names is a hand an individual gave itself. An open individual has it. A
  closed one cannot have one: closed individuals do not change themselves.
- The list of hands is made once and everything takes it from there: the turn, memory formation,
  settling, the exam, `script`, what a kit's tool may call, a subagent's hands. Today three of
  those read `TOOLS` directly.
- The first three capabilities are the ones the two recipes need: `self-change` (mutate, the look
  at itself, offers to the species), `commands` (`bash`, `jobs`, `script`, subagents and workers of
  another kind: each of them runs anything) and `kits` (taking, dropping, writing and offering
  kits). The rest are cut out in the same step, since a closed recipe means nothing while part of
  what is optional cannot be named.

## The prompt

`brain/prompt.md` stays one file. The paragraphs of a capability are marked with comment lines
that the assembly removes; a marked block is whole paragraphs, with no slots inside a sentence and
no conditions in the middle of a text. For an individual with no recipe the assembled prompt is
the same as today's, character for character. A recipe's own paragraph says who the individual is
and whom it lives for, and nothing a capability already says.

Where one paragraph speaks of two capabilities it has to be rewritten. Each such change is a
small pull request of its own, shown before and after, for the owner's word.

The manual tells an individual what the marks are, so that it does not clean them away.

## What holds a recipe

A limit is worth something only in an individual that does not change itself: the body and the
brain are an individual's own to rewrite, and the species rule is no wall. So:

- A recipe that takes hands away and leaves `self-change` is not loaded, and says why.
- With `self-change` off, the stem refuses every mutation but an update to the species.
- `steady` is held in what it promises (the stem refuses), and keeps its command line, which
  could get round it. That is for an individual its owner trusts, not for one that talks to
  strangers.
- Individuals that rewrite themselves have no capability off, so whatever they do to their prompt
  or their code never meets a recipe. They are not asked to keep to the borders.
- The borders are held in the species, by a test made for every closed recipe: its assembled
  prompt names no tool of a capability it lacks, its tools are the core and what it names, and no
  wake of its schedule belongs to a capability it lacks. An offer that crosses a border fails it.

## Updates without mutation

Today an update to the species is a mutation the individual makes itself, so an individual
without `mutate` never moves to a new generation. The stem learns to take the species for such an
individual: the same gates, the same one step back, no turn of the agent's. This is a step of its
own, and it also takes away the five requests an update costs an ordinary individual, if the owner
wants that for them later.

## The person served

A learner is not the owner and not a stranger. Today a message from someone who is not the owner
is answered, but pictures are shown and older memories are brought back only for the owner's
words. `serves` names a third standing: the person the individual lives for, whose words bring
memories back and whose pictures are seen, and who can allow nothing, interrupt nothing and pair
nothing. The owner of such an individual is the service.

## Scouts

A kind of individual keeps a few with `self-change` on, with people who are trusted. What they
mend is offered to the species and reaches the rest of their kind as an update.

## Keeping today's individuals whole

Measured on 2026-12-13 against the species' tip, both at it: Morsel changed 14 files of code and
added one paragraph to the prompt; Kocia changed 22, the prompt not at all, and added a tool to
`TOOLS` and her own loading of the GitHub kit in `body/main.ts`. Neither touched how a request is
assembled; both changed what is known and awaited, how work is kept, when to wake, and the look at
itself.

- The first step is a rearrangement with nothing new in it. For an individual with no recipe the
  request to the model is the same byte for byte before and after: prompt, tools, their order,
  their descriptions. A test holds that.
- Before it is offered, it is merged with each live individual's lineage in a clone apart, and
  where it collides the change is moved, not the individual. The files to watch are `body/main.ts`
  near the loading of kits, and those of the schedule and the look at itself.
- It is rolled out to one individual at a time, with the step back the stem has, and each one's
  own daily measures are compared before and after.
- Recipes come second, and run only in an individual born with one. No living individual has one
  or gets one.

## Steps

1. Capabilities and the assembly of the prompt and the hands from them, with no recipe: nothing
   changes for anyone.
2. Recipes: the description, birth by one, `with` and `without`, born-with kits, the test for
   closed recipes, the refusal of mutations by the stem.
3. Updates taken by the stem.
4. The person served.

## Where recipes live

In the species, beside `species/primal.json`: a directory an individual cannot change, so it
cannot change its own recipe. The installation records the recipe's name at birth, and a new
recipe is a pull request. A recipe's letter therefore lies in a public repository; the owner
accepted that on 2026-12-13.

## Open

- Whether ordinary individuals should also take updates through the stem once step 3 exists.
