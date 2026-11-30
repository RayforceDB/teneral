# Subagents of other kinds: Codex, Claude Code, and whatever comes next

A design, agreed with the owner on 2026-11-30 and read by an individual whose body it would change; what it said is taken in below. Nothing here is built yet.

## What it is for

An agent has workers of its own: subagents, on its own model, with its own hands. This gives it
workers of other kinds: a coding agent somebody else makes, such as Codex or Claude Code, run on a
task in a repository and answered to as a subagent is. The agent leads; they do the work.

The reference is a workbench such as Orca, which runs each agent's own program in a terminal in a
worktree and lets a lead read, wait and type. That serves a person who looks at the same
terminals. Nobody looks at an agent's, so what is taken from it is the shape (a copy of the
repository for each worker, a branch back, a handoff, a word sent to a worker that is at rest) and
not the terminal.

## What was decided

- **The agent leads.** This is a tool of its body, not a command of the owner's.
- **They run in the agent's container.** They see what the agent sees and nothing else.
- **They are spoken to in turns, with no terminal.** One turn is one run of the program in its
  non-interactive form, with its events as JSON; the conversation goes on by resuming the same
  session by its id.
- **They are given every permission.** The point of trust is the agent. Nothing asks the agent,
  or the owner, whether a worker may run a command.
- **They work in any repository** the agent names: its own workspace, or its clone of another
  project.
- **They have sign-ins of their own**, which the owner makes once. The plan the agent thinks on is
  not theirs unless the owner signs them in to it.
- **The agent chooses** who gets a task, with a few words of guidance and a count of how past
  choices ended. No rule in the code routes a task.
- **A tier, not a model's name.** The agent says `light`, `standard` or `heavy`; a file of its
  body says which model and which effort that is for each kind of worker.
- **The tool stays `subagent`.** "The agent" is the individual itself everywhere in its prompt and
  its journal, and a worker is its subordinate whatever thinks inside it.

## Three layers

**A driver**, one for each kind of worker: `own` (the subagent there is today), `codex`, `claude`.
It knows how one turn is run and how its events are read, and nothing else: no copies, no queue,
nothing of the agent's journal.

```ts
interface Driver {
  name: string;
  /** Whether it is installed and signed in, and not held by a limit of its plan. No request is made. */
  ready(): Promise<{ ok: true } | { ok: false; why: string }>;
  /** One turn: a new session, or the next turn of the session whose id is given. */
  turn(spec: {
    dir: string; prompt: string; session?: string;
    model: string; effort?: string; signal: AbortSignal;
  }): AsyncIterable<AgentEvent>;
}

type AgentEvent =
  | { type: 'session'; id: string }
  | { type: 'step'; kind: 'text' | 'tool'; summary: string }
  | { type: 'usage'; input: number; output: number }
  | { type: 'end'; outcome: 'answered' | 'failed' | 'limit'; text: string };
// A stream that ends with no `end` is a turn that was cut off, and the keeper says so: the last
// text that was read is kept and shown, and is never taken for an answer.
```

**The keeper of workers**, one for all drivers: what `body/subagents.ts` does today, made general.
The copy of the repository, the queue and the places, the limits of time and tokens, the worker's
own journal on disk, the waking of the agent with what a turn came to, the branch, going on after
the body was restarted, the count of outcomes. It turns a tier into a model and an effort by
`body/agents.json` and hands them to the driver.

**The tool**, which speaks to the keeper and knows of drivers only their names.

A new kind of worker is then one file with a driver and a line in `body/agents.json`, which an
agent adds by a mutation. The subagent of today is no special case: the same queue, limits and
count. A driver is tested on recorded streams of events, with no real program.

The interface leaves out, on purpose: permissions (there are none) and a terminal. A word said to a
worker in the middle of its turn is the keeper's to deliver, and how it can depends on the kind
(below).

## The tool

`subagent` as it is today, with what it has kept and three things added. Today's actions are
`start`, `list`, `peek`, `message` and `stop`, and a reader with no hands (`hands: none`, with the
`material` it is to read): none of these changes its meaning for a subagent of the agent's own.

| Action | Arguments | What it does |
|---|---|---|
| `start` | `name`, `task`; `hands` and `material` as today; new: `who`, `tier`, `where`, `from` | Sets a worker on a task. `who` is `own` when not given, and a call of today means what it meant. `where` is the repository it works in a copy of (the agent's workspace when not given); `from` makes it a handoff. |
| `list`, `peek` | as today | All of them, with who and at which tier; the last steps of one. |
| `message` | `name`, `text`; new: `tier` | A line to one. See below for when it arrives. |
| `stop` | `name` | Ends the work under way. What it changed still comes back. |
| `close` (new) | `name`, `outcome` (`taken`, `dropped`), `why` | Ends a worker that rests, records how it ended, removes its copy. |

**A reader with no hands stays what it is**: no tools and no copy of any repository, only the task
and the material. It is of the kind `own` alone. That it has nothing to act with is the point of
it, and no program of somebody else's is a reader in that sense.

**Where the kinds differ**, said outright because one tool covers both:

| | `own` | `codex`, `claude` |
|---|---|---|
| A `message` to one that works | reaches it at its next step, as today | is kept, and is its next turn when this one ends |
| A `message` to one that rests | there is none: it ends when it has answered | begins its next turn |
| When it has answered | it is over; its copy is removed and its branch stands, as today | it rests, with its copy and its session, until `close` |
| `stop` | ends it; what it changed comes back as its branch and the copy is removed, as today | ends the turn; the copy and the session stay, and it rests |
| The body restarted, same generation | it goes on from its own journal in the copy it had, as today | the turn is lost; it rests, marked as cut off, and a `message` goes on with its session |
| The body restarted, another generation | closed as cut off, with its last words, as today | the same as above: its program is not the body's code |

A worker of another kind therefore has a life a subagent has not: it waits for a place, works, has
answered and rests, and is closed, with as many turns between the last two as the agent wants.

**What wakes the agent** is the end of a turn: an answer, a failure, a limit of the plan, a limit
of time. One message: the name, who and at which tier, what it came to in at most 4,000
characters, the branch with the two commits it lies between (where the copy began and where it
stands now: the branch moves with the next turn, and a review is of one exact state), what it cost. What ended while the agent was in a turn of its own arrives
as one message. It is a worker's word, not the owner's, and says so.

- A script of the agent's cannot call `subagent`: it spends somebody's plan and starts what cannot
  be taken back.
- A worker that has rested for more than a day unclosed stands on the agent's agenda, so that
  copies and an unfinished count do not pile up unseen.
- Nothing of a worker's reaches anywhere by itself. The agent takes a branch with its own hands.
- A turn whose stream was cut off before its end is `interrupted`, with what was read of it and
  what reached the branch; it is never reported as an answer.

## What does not reach the agent

A worker's events (each step, each command, each output) go to its own journal on disk, as a
subagent's do today, and nowhere else: not into the agent's journal, not into a request. The agent
is shown one result for a turn. The rest it reads when it wants to, as a file or by a script,
whose reading enters no request.

A result is appended to the conversation, so it changes nothing that stood before it and costs no
cache. It is kept short all the same: a tool's output is shown whole only among the newest 40,000
characters, and each output that leaves that window is rewritten in place.

## Copies, branches, handoff

**The copy.** `where` is a directory with a git repository that the agent can see. A worker gets a
clone of its own under `.teneral/subagents/<name>-<id>/work`: local, sharing objects, so cheap for
a large repository too. It holds the directory as it stands, uncommitted work included. Two
workers in one repository have a copy and a branch each.

**It lives until `close`.** A session of Codex or Claude Code belongs to the directory it began
in, so it can be gone on with only in the same copy at the same path. At most eight workers rest
at a time; a ninth `start` is refused until something is closed.

**The result.** At the end of each turn the keeper commits what the worker left uncommitted and
brings the copy's head into the repository it was copied from as the branch `subagent/<name>`. The
worker's own commits are kept as they are (a subagent of today comes back as one commit). The
branch moves with every turn.

**A handoff.** A worker started `from` another gets a copy at the head of that one's branch, and
that one's last result is put before its task, marked as a worker's word. The earlier worker is
not closed by it: when one writes and another reviews, the writer is told what the reviewer found.

**What a worker can do outside.** It has every permission, and the environment of the agent's own
`bash`: no variable named as a key or a token, and no path to the agent's sign-ins, so the agent's
`git` and `gh` are signed in to nothing in its hands. What is published, the agent publishes, by
its own ways. That is a guard against an accident and no guarantee: a worker runs as the same
user and can read the file that holds a token. A worker that cannot publish at all wants a copy
and a profile the agent's credentials cannot be reached from, which is privilege separation
(`BACKLOG.md`) and no part of this.

**Its own state**, sessions and sign-in, lies in `.teneral/auth/agents/<driver>/`. The container's
home directory goes with the container.

## Tiers

| Tier | For |
|---|---|
| `light` | Mechanical work: a rename, a change after a pattern, tests carried over, facts gathered from code. |
| `standard` | An ordinary task that is clearly put. What is meant when none is named. |
| `heavy` | A design, a hard fault, a review of somebody's work, anything where a mistake is dear. |

`body/agents.json` says what a tier is for each kind of worker:

```json
{
  "codex":  { "light": { "model": "...", "effort": "low" },    "heavy": { "model": "...", "effort": "high" } },
  "claude": { "light": { "model": "sonnet", "effort": "low" }, "heavy": { "model": "opus", "effort": "high" } }
}
```

It is a file of the body: an agent changes it by a mutation when a model comes out or the count
says a tier was chosen badly. A model's own name may be given in a call. A tier that names a model
the plan does not have is refused at once, in words; no other model is taken silently.

The same holds for `own`: a subagent of today has one model for all (`TENERAL_SUBAGENT_MODEL`).

## Whom to give what

Guidance in the tool's description, no more:

- **A subagent of its own**: a small task that two paragraphs can put; several at once; text
  nobody vouches for, read by one with no hands.
- **Codex or Claude Code**: long work in a repository by itself, across many files, building and
  testing and mending; and a second opinion, from a model that did not follow the agent's own
  reasoning.
- **One writes, another reviews**: the one case that wants both.

Between the two the seed prefers neither. The choice rests on who is `ready`, on the count, and
on what the agent has learned and set down as a lesson of its own.

**The count**, which comes after the first driver works and not with it. The note `body.subagent.v1` gains: who, the tier, the repository, the turns, the
time, the tokens, and the outcome said at `close`. From these, with no model asked: for each kind
and tier, how many were taken, sent back to be done again, dropped, and what they cost. The agent
sees it in `list`, the owner as a row of `/usage`. What other kinds of workers cost is no part
of the agent's own tokens of a day, since another plan pays; it is shown beside them.

## Installing and signing in

**Where the programs come from.** Not from the image: both are packages of the body, named in
`body/package.json` and pinned by `body/bun.lock`, installed by the stem with no script run. One
way for both, so that a third kind is added the same way and nothing is special about any.

- `@openai/codex` 0.171.0 brings the package of its platform; `node_modules/.bin/codex` is a
  script that starts the native program in it, and runs under Bun, which is `node` in the image.
  `--version` answers `codex-cli 0.171.0`.
- `@anthropic-ai/claude-code` 2.1.332 brings the package of its platform, whose file is a native
  program that `node_modules/.bin/claude` points at. `--version` answers `2.1.332 (Claude Code)`.

Both were installed with scripts ignored and started in the image, on Linux x86-64, with nothing
signed in. (Codex is also published as a release archive, which would make it an organ; an
individual tried that and it runs too. It is not the way taken, for the sake of one way.)

What a driver has to know of each, read from those versions:

- Codex: `codex exec --json PROMPT`, and `codex exec resume --json SESSION_ID PROMPT` to go on. A
  session is named by its id, never as "the last one". Its profile is where `CODEX_HOME` says:
  `config.toml`, the sign-in, and `sessions/`.
- Claude Code: `claude -p --verbose --output-format stream-json PROMPT`, with `--resume
  SESSION_ID` to go on. `--verbose` is needed: without it the program ends before the stream
  begins. Its profile is where `CLAUDE_CONFIG_DIR` says, with the sessions under `projects/`.
- **A stream that says success is not enough.** Not signed in, Claude Code printed a `result` of
  subtype `success` and ended with status 1. A turn has ended well only when the stream says so
  and the program ended with status 0.

**Signing in.** `./one setup agents`, a step of the setup as `./one setup github` is. For each
kind of worker it runs that program's own sign-in in a container, with its directory of settings
at `.teneral/auth/agents/<driver>/`. The owner signs in in a browser; `.env` holds no key. One may
be signed in and another left out.

**Ready.** A driver's `ready()` looks for the program and the sign-in, and remembers until when
the last run was held by a limit. The agent is told which workers it has when that first is so and
when it changes.

**Settings.** The places are one number for all (`TENERAL_SUBAGENTS`). One is new:
`TENERAL_AGENT_MINUTES`, how long one turn of another kind of worker may last; 60 when not set.

**Outside the body** is the step of the setup alone, in `keeper/`. The drivers, the keeper of
workers, the tool and `body/agents.json` are the body's.

## When something goes wrong

Every turn ends in one result for the agent, never in silence.

| What happened | What the keeper does |
|---|---|
| The program fell over or answered an error | `failed`, with the end of what it printed. The copy and the session are whole. |
| A limit of the plan | `limit`, with when it lifts; the driver is not `ready` until then. It is not tried again by itself: to wait, to take another worker or to do it itself is the agent's choice. |
| The limit of time or of tokens was reached | The turn is ended; the result says what reached the branch. |
| Nothing for ten minutes | It is taken for hung and ended. |
| The agent's body was restarted | The turn under way ends with the body. At the start the worker is at rest, marked as cut off by a restart; its session is whole. |
| The events cannot be read | A line is passed over; when the end of the turn is among them, the last text that was read is the result. |

A worker's program runs in a process group of its own with a watcher, as a `bash` command does:
when the body dies, so does it.

## Tests

- The drivers, on recorded streams of each program: a turn, a turn gone on with, a failure, a
  limit, a stream with rubbish in it. No real program runs in a gate.
- The keeper, with a driver made for the test: the queue, the limits, results that arrive
  together, a handoff, a restart, a closing.
- One test from end to end with a stand-in program that writes into its copy and prints events:
  the copy, the branch and the result.
- Against the real programs by hand, after a sign-in. A pull request says what was run and what
  was not.

## Order of work, and whose it is

The individual that read this takes what can only be found out in a body; the species takes what
every individual shares.

1. **The individual:** how each program is installed and run in the image: the pinned native
   archive of Codex, and Claude Code as a package with no install script or as its native program;
   the hash, a start, `--version`, and the flags for JSON and for going on with a session as the
   pinned versions have them. In a throwaway directory with an empty home, nothing signed in.
2. **The species:** the driver's interface and the keeper; the subagent of today moves onto the
   driver `own` with nothing changed in what it does, and the tests of today hold that.
3. **The species** writes the driver for Codex, then the one for Claude Code; **the individual**
   tries each on the pinned versions and accepts it: a start, an answer, a turn gone on with, a
   stop, the branch, and the two restarts apart (the same generation, another one).
4. **The species:** tiers, `message` with a tier, `close`; then the count and the row of `/usage`.
5. **The species:** `./one setup agents`. A sign-in by hand for one driver comes earlier, before
   step 3's trial, since nothing can be tried on a real program without one.

## Left open

- Whether a session of each program can be gone on with under another model, or a change of tier
  has to be a handoff.
- What each program prints when a plan's limit is reached, so that `limit` is told from `failed`.
  It is taken from a real event when one happens, with what is private removed; no plan is used
  up to see it.
- An answer from a model and a session gone on with were not tried: both want a sign-in.
- Codex, run from its release archive under `/tmp`, would not make its helper links on the PATH,
  though the program ran; whether the package does the same where a worker really runs is to be
  seen at the first trial.
