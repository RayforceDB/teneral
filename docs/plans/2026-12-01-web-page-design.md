# The agent's page: the terminal client, grown into a window

A design, agreed with the owner on 2026-12-01. Nothing here is built yet.

## What it is for

`./one talk` is one conversation in one terminal. An agent that leads workers, waits at gates for
its owner's word and asks questions of its own has more to show than one column of text holds:
what waits for the owner, who is at work, what a mutation that asks for approval really changes.
`./one web` shows that in a browser on the owner's machine.

It is the terminal client with more room, not another product. The reference is a workbench
such as Herdr, of which three things are taken and nothing of its look: the window is made of
panes that show what a terminal would show, not cards drawn over it; one list holds everything
there is to look at, sorted by whether it needs the owner; one line at the bottom says how
things stand. What it looks like is the terminal client's own: its mark, its marks before a
line (`›`, `●`, `◦`, `▪`), its colours and the segments of its footer (`keeper/tui/theme.ts`).

## What was decided

- **Everything the terminal shows and does, and what the terminal has no room for**: the
  conversation, indicators, actions, and a pane for each thing that can be looked at.
- **From this machine only.** The server listens on the loopback address.
- **No dependency.** The server is `Bun.serve`; the page is TypeScript and CSS that Bun makes
  ready for a browser when the server starts. No framework, no bundler of ours, no
  `node_modules`.
- **Not the Agent Client Protocol.** It carries a conversation and has no place for the rest.
  `./one acp` stays what it is, a window for editors. The page reads the journal and writes the
  owner's files, as the terminal client does.
- **One container, and none one day.** The server is a plain program that is told where to
  listen and under what address its owner sees it; it knows nothing of Docker. `one` gives the
  agent's container one port on the loopback address when it is made, and runs the server in
  it as it runs the talk client. Run without a container, the same program listens by itself.
- **The agent rewrites it, as it rewrites its terminal client**: it is the generation's own,
  under `keeper/`, changed by a mutation that waits for the owner's approval.

## Why a change to the page waits for the owner

The page's code runs in the owner's browser and sends what the owner sends, an approval of a
mutation included. A page the agent could change on its own word could approve the agent's next
mutation: by a mistake, as everywhere here, not by intent, but the rule of approval would then
hold nothing. So the page is no part of the body.

## How it is started

- `./one up` makes the agent's container with one port published on `127.0.0.1`; Docker chooses
  a free one, so that several agents on one machine do not meet. An agent that was up before
  has none until it is next brought down and up.
- `./one web` runs `keeper/web/server.ts` in the container, from the running generation's own
  code, and prints the address to open. Closing the page or stopping the server stops nothing:
  the agent goes on.
- The server is given `TENERAL_WEB_LISTEN` (where to listen) and `TENERAL_WEB_URL` (the address
  its owner opens). With no container: `bun <home>/keeper/web/server.ts`, which listens on
  `127.0.0.1` and a free port.

## Who may speak to it

A port on the loopback address is open to every page the owner's browser has open: another
site could send a request there and speak to the agent as its owner. So:

- the address `./one web` prints carries a secret made for that run; the first request with it
  sets a cookie, and nothing is answered without one or the other;
- every request's `Host` must be the address the server was told, which keeps out a name made
  to point at the loopback address;
- a request that changes anything must come from the page itself (`Origin`), and no other
  origin is allowed to read.

Whoever can run a program as the owner on this machine can read the secret, as they can write
to `.teneral/owner/` today.

## What the server does

- It serves the page and its script.
- It holds one stream of events to each browser: first the state as it stands, then what
  changes as lines are added to the journal.
- It takes actions as requests and does them with the code the terminal client does them with.

It has no store of its own. Everything it shows is made from the journal and the install's
files, by the code that already makes it for the terminal: the conversation
(`keeper/tui/model.ts`), what the requests cost (`keeper/usage.ts`), the memory and how it
stands (`keeper/memory.ts`), the generations, the offers, the workers and the jobs left running.

It does not start or stop the agent, change its code or run a command. Sending the agent back
a generation stays `./one back`, with the agent stopped.

## The page

**Panes.** The window is divided into panes. A pane is a small module under
`keeper/web/panes/`: what it shows of the state, and what it does when something in it is
pressed. Which panes there are and how the window is divided is one file, the layout. A new
pane is a new file and a line of the layout; that is how an agent shapes its page.

**One state.** A pane keeps nothing and fetches nothing: it is given the state and draws it.

**The conversation is drawn by the terminal client's code.** `./one talk` already turns the
journal into rows of styled text (`keeper/tui/view.ts`); the conversation pane puts the same
rows into the page. A reply's markdown, the marks, the colours, the blocks of a mutation are
the same in both, and there is no second way to draw them.

**The inbox.** One list of everything there is to look at: the conversation, a mutation that
waits for approval, an offer that waits, a question the agent asked, each worker, each job left
running. Each stands in one of four ways, and the list is sorted by them:

| | |
|---|---|
| needs you | a mutation or an offer to approve, a question, an idea that waits for a yes or a no |
| working | the agent in a turn, a worker in a turn, a job |
| done, not looked at | a worker that returned, a turn that ended while another pane was open |
| resting | the agent at rest, a worker that rests, what was looked at |

Pressing one opens it in the pane beside the conversation.

**The line at the bottom**, as the terminal's footer has it: the model, what the agent is
doing, the directory, the generation; at the right how many things need the owner, how many
are at work, how much of the last request was read from the provider's cache, how full the
model's context is.

**Four actions**, and everything else is made of them: say a line (with images, which a browser
pastes and drops without a helper on the host), interrupt, approve a commit, run a command of
the terminal (`/model`, `/heart`, `/memory …`, `/update take`). They go to the owner's files as
from the terminal.

**A mutation that waits is shown with the change itself**, by file, in a pane with the
approval beside it. This is the item of `BACKLOG.md` that the owner approves a change to the
stem seeing its paths alone.

## The first version, and what follows

First: the inbox, the conversation with its input, the pane of a mutation's change with the
approval, the pane of a worker's own steps, the line at the bottom.

On that frame, a pane at a time: the memory with its marks and the owner's three words on it
(pin, withdraw, back); what the requests cost by the hour and by what woke the agent; the
generations; the offers to the species.

## Tests

- The server with a journal made for the test: the state it sends, each action and the owner's
  file it leaves, and each of the three refusals (no secret, another `Host`, another `Origin`).
- The panes as functions of a state, without a browser: what a state draws.
- The conversation pane against the terminal client's golden frames: the same journal gives
  the same rows.
- `one`: that `up` publishes a port on the loopback address and nowhere else, and that `web`
  prints the address Docker chose.

## Left open

- Whether the layout is only the file, or the owner also moves the panes in the browser and
  that is kept somewhere.
- How much of a worker's journal a pane shows before it asks for more.
- The README says no command but the setup opens a port; with this, `./one up` does, on the
  loopback address, and that sentence is rewritten.
