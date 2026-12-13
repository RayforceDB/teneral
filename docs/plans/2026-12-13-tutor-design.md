# A tutor built on teneral

A design, agreed with the owner on 2026-12-13. Nothing here is built but a test stand
(`../tutor-spike`) and prototype screens. It leans on recipes
(`2026-12-13-recipes-design.md`) and adds requirements to them, listed at the end.

## What it is

A language tutor as a service: one individual for each learner, behind an application. The learner
does not know what is on the other side. What makes it worth building on an agent is what
exercises alone do not give: it remembers the person, it comes to them by itself, and the one who
writes the reminder, speaks in the call and explains the error is the same companion.

The first course is English for Russian speakers. The audience is broad, teenagers included: age
at sign-up, parents' consent and the voice provider's terms for minors are to be settled before
access is opened, and are not settled here.

## Who does what

- **The individual** (teneral, recipe `tutor`). Holds everything known of the learner and decides
  what is next: which lesson, what to repeat, what goes into the briefing of a call, whether to
  write today. It has no command line, does not change itself and takes no kits. Its owner is the
  service; the learner is the person it serves.
- **The kit `tutor`**, the engine. Nothing in it is about a language: the map of topics, habits and
  when they are due, lessons and exercises as data, sessions, and the door the service speaks to
  the individual through.
- **A course**, a kit of data: `english-ru` holds the map of topics by level, the errors typical of
  Russian speakers, the kinds of exercise it uses and the briefing for the voice. Another subject
  is another course kit. Which course an individual has, the service says when it sets it up.
- **The service**, a project of its own: the web application and its server. Accounts, which
  individual is whose, showing lessons, checking closed exercises on the spot, opening voice
  sessions, notifications. It decides nothing about a learner and writes no content.
- **GPT-Live** (`gpt-live-1.1`): the individual's voice for the length of a call, not its brain.

The course, the exercises and their checking live in the service and do not depend on teneral.
Should an individual for each learner prove too dear, the brain is what is replaced, not the
application.

## What is kept of a learner

In the individual's ordinary memory: who they are, their native language, aims, interests, how
they asked to be corrected, and what was talked about.

What the kit adds:

- **An observation**: one case, when and where (voice, exercise, chat), what was said, what is
  right. A note in the journal, never changed.
- **A habit**: what is really to be mended ("drops the copula", "confuses since and for"), with its
  topic on the map. The individual assigns observations to habits; work is done on habits.
- **A place on the map**, for each topic: not begun, explained, in practice, mastered, and on what
  evidence.
- **Sessions**: lessons and exercises with the learner's answers; calls with their briefing,
  transcript and review.

Of a habit the store keeps: how often it was seen, when last, when it was last got right, and when
it is due for a check. The time to the next check grows with each right use and starts over at an
error. What goes into today's briefing and what is to be repeated are queries, not a model's
thinking. The journal is the record and the tables are built from it.

**A topic is mastered by free speech**: the learner used it rightly by themselves several times on
different days, in a call or a free answer. Exercises take a topic to "in practice" and no
further.

## Lessons and exercises

A lesson is a sequence of blocks of set kinds (explanation, example with the part that matters
marked, right and wrong side by side, dialogue, a typical error, a table of forms, a hint, a
picture), not text: the application draws each kind once and well, and the individual chooses and
fills them. The same holds for the "Today" screen and the review of a call.

An exercise has its task, its key, the topic or habit it tests and what to say after an error.
Closed kinds (choose, fill, match, order the words, mend the phrase) are checked by the
application against the key at once. Open kinds (translate, answer freely) are checked by the
individual. A typed answer that matches nothing in the key is not called wrong: it goes to the
individual, since calling a right answer wrong is worse than a few seconds' wait. A kind of
exercise is a unit a course may add: a shape of data, how it is shown, how it is checked.

The individual decides what is needed; a tool of the kit writes the set with a narrow request to
the model, without the individual's whole context. Before anything is shown it is checked: its
shape, that the key is the one answer, and a second request that solves it blind; where that
answer differs from the key the exercise is not shown.

Content is made between sessions, so a next lesson always lies ready, and a copy lies with the
service, which opens it at once even while the individual is busy. Every answer comes back to the
individual, and a wrong one is an observation like one heard in a call.

A session is put together from units (a piece of explanation, a batch of exercises, a talk), each
with its length. How long, how many days a week, with talk or without is the learner's choice,
asked when they meet; the individual builds to it and may propose to change it.

## The call

- **Before.** The briefing is ready beforehand: the tutor's character, a few lines on the learner,
  today's focus (habits due for a check, the topic of the last lesson), how to correct for this
  level and this learner, and earlier talks worth coming back to. At most 16,000 tokens of
  instructions and 8,000 of earlier conversation.
- **Start.** The service takes the briefing and opens the session with its own key; the sound
  goes between the browser and the provider directly. There is no key a browser could hold.
- **During.** The transcript is set down in the journal and wakes nobody. A question to memory is
  answered by a query to the store, with no model; the event that asks carries no text, so what
  was asked is read from the transcript. Past half an hour the service hands the voice model a
  fresh digest, since its own context ends about then.
- **After.** One turn of the individual: observations and habits, right uses (the evidence of
  mastery), what was talked about, the next briefing.

**Correcting.** Free talk by default: never interrupt, correct after a finished thought, one or
two points at a time by saying the phrase back rightly, name an error plainly only when it keeps
coming back, and write the rest down silently. Drilling ("say it in a full sentence", "again")
happens when the learner asks or the session's plan has it, never by the tutor's own slide into
it; on the stand it slid. The voice model has no settings for pauses or interruption, only the
briefing, so this is held by measuring each call: interruptions, corrections a minute, the share
of the native language, the share of the learner's speech. The briefing is the course's data and
is changed by us from those numbers.

**Two languages.** The tutor speaks the language learned. The native one is for a beginner who
would not understand otherwise, for a word the learner is stuck on, for one sentence on an error
that keeps coming back, and for arrangements outside the lesson; then back at once. How much of
it there is, the individual sets by level, and its fall is a measure of progress.

**How much voice.** A limit by plan, for example ten minutes a day in the basic one. The tutor
knows what is left and builds the session to it. Voice is likely the largest cost of a learner:
five minutes a day is about 7.5 dollars a month at 0.05 a minute.

## The application

A full web application first; the phone later. It opens on **Today**, written by the tutor: two
or three sentences on what is for today and why, then the units of the session. The other screens
are the session, the call, the chat with the tutor, the path (the map with its states, and the
habits in work), and settings. A reply in the chat comes whole, not word by word.

The look is "night broadcast": dark, violet, one lime source of light, one coral detail. The tutor
is **Mika**, a night fox in glowing radio headphones, drawn in ten states (greeting, listening,
speaking, remembering, correcting, reading an answer, glad, calling, asleep, a portrait); the
headphones' glow tells listening from speaking. Icons are vector, a line and one lit dot. Pictures
of topics and of Mika are drawn by an image model from one shared paragraph of style, a picture
for about four cents; nobody draws by hand. The prototypes and the sheets are on the canvas the
owner has; the scripts and the originals are in `../tutor-spike/art`.

## Cost and how individuals are kept

Measured on 2026-12-13 on the two living individuals: a container holds 0.7 GB at rest and up to
5.5 GB at work, an install 2 to 3 GB of disk, and a day is 200 to 3,600 requests and 18 to 409
million input tokens, more than half of them read from cache. They run on a ChatGPT plan; a
service cannot, and at prices for tokens an ordinary individual is out of the question.

A tutor has to be two orders quieter: the review of a call, tomorrow's session, a decision about a
reminder, a few replies, some 10 to 30 requests a day. That figure is an estimate. The recipe
gives most of it (no self-change, no look at itself, no work on code), and two things more are
needed: its own rhythm of waking, and its own size of request.

The first version is 10 to 30 learners with individuals that live all the time in a container
each, set up by a script. Its first task is to measure what a learner costs a day, brain and voice
apart, and which model the brain needs. For more than that individuals must sleep: stopped, and
woken by the service when the learner comes or something is due, which means an individual says
when it is to be woken and wakes fast. That is not begun before the first learners show the
product is wanted.

## What this asks of teneral, beyond the recipes design

- A kit may keep tables of its own in the database and query them. Today a kit has only notes in
  the journal.
- A recipe sets the rhythm of waking and the size of a request.
- A kit's door over HTTP, for a service that is the owner.
- Later: an individual that can be stopped and says when to wake it.

## Order

1. Recipes, step 1 (capabilities, nothing changes for anyone), with the two additions above in
   mind.
2. The kit `tutor` and the course `english-ru` against one individual by hand: habits, a lesson,
   an exercise set with its check, a briefing, the review of a call. The stand becomes its page.
3. Recipes, steps 2 to 4, and the recipe `tutor`.
4. The service and the application, for the first learners.

## Open

- The brain's model. For now it stays as it is, on the ChatGPT plan the individuals use (the
  owner's decision of 2026-12-13). Whether that plan's terms cover a service for other people is
  not checked; the price of a model in the API and which one are looked at before access is
  opened.
- Whether the voice model holds "do not interrupt" well enough from the briefing alone.
- Minors: consent and the providers' terms.
