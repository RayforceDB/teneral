# Subagents of other kinds: Codex, Claude Code, and whatever comes next

A design, agreed with the owner on 2026-11-30. Nothing here is built yet.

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

The interface leaves out, on purpose: permissions (there are none), a terminal, and a word said to
a worker in the middle of its turn.

## The tool

`subagent`, with a field `who` that is `own` when it is not given, so that a call of today means
what it meant.

| Action | Arguments | What it does |
|---|---|---|
| `start` | `name`, `who`, `tier`, `where`, `task`, and `from` when it is a handoff | Sets a worker on a task in a copy of the repository `where` (the agent's workspace when not given). |
| `tell` | `name`, `text`, and `tier` to change it | The next turn of the same session: a question answered, a remark, "do it again". |
| `status` | `name`, or none for all | Who is at what, the time and tokens it took, its last lines, and the count of outcomes. |
| `stop` | `name` | Ends the turn under way. The session and the copy stay. |
| `close` | `name`, `outcome` (`taken`, `dropped`), `why` | Ends the work, records how it ended, removes the copy. |

A worker waits for a place, works, has answered (it rests; its copy and its session are whole, and
it can be told more), and is closed. Between the last two lie as many turns as the agent wants.

**What wakes the agent** is the end of a turn: an answer, a failure, a limit of the plan, a limit
of time. One message: the name, who and at which tier, what it came to in at most 4,000
characters, the branch, what it cost. What ended while the agent was in a turn of its own arrives
as one message. It is a worker's word, not the owner's, and says so.

- A script of the agent's cannot call `subagent`: it spends somebody's plan and starts what cannot
  be taken back.
- A worker that has rested for more than a day unclosed stands on the agent's agenda, so that
  copies and an unfinished count do not pile up unseen.
- Nothing of a worker's reaches anywhere by itself. The agent takes a branch with its own hands.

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
its own ways. This guards against a mistake and not against intent: a worker runs as the same
user and can read the file that holds a token.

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

**The count.** The note `body.subagent.v1` gains: who, the tier, the repository, the turns, the
time, the tokens, and the outcome said at `close`. From these, with no model asked: for each kind
and tier, how many were taken, sent back to be done again, dropped, and what they cost. The agent
sees it in `status`, the owner as a row of `/usage`. What other kinds of workers cost is no part
of the agent's own tokens of a day, since another plan pays; it is shown beside them.

## Installing and signing in

**Where the programs come from.** Not from the image. A program is a package of the body
(`body/package.json`, installed by the stem with no script run) or an organ (`body/organs.json`,
a release archive by its hash). Which fits each is not known yet and is the first thing to find
out:

- Codex is published as release archives of a native program, which is the form of an organ.
- Claude Code as a package is made for Node, and the image has Bun; it may also need an install
  script, which the gate does not run. If it does not run that way, its native program is wanted
  as an archive at an address that does not change.

Should Claude Code fit neither, the choice is Node in the image (a change to the `Dockerfile`,
which is the owner's) or that driver later. The interface is the same either way.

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

## Order of work

1. How each program is installed and run in the image.
2. The driver's interface and the keeper; the subagent of today moves onto the driver `own` with
   nothing changed in what it does.
3. The driver for Codex, then the one for Claude Code.
4. Tiers, `tell`, `close`, the count.
5. `./one setup agents`.

## Left open

- Whether Claude Code runs in the image without Node.
- Whether a session of each program can be gone on with under another model, or a change of tier
  has to be a handoff.
- What each program prints when a plan's limit is reached, so that `limit` is told from `failed`.
- The flags were read from the versions on the owner's machine (Claude Code 2.1.332, Codex
  0.171.0); they are to be read again from the versions a body pins.
