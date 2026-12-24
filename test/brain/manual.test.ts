import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The contracts the manual states, each pinned by a phrase so that one cannot be dropped unnoticed: how the stem starts,
// judges and rolls back a generation, what a mutation must pass, and how the journal and the provider are held.
const core = readFileSync(join(import.meta.dir, '..', '..', 'brain', 'prompt.md'), 'utf8');
const manual = readFileSync(join(import.meta.dir, '..', '..', 'brain', 'manual.md'), 'utf8');
const prompt = `${core}\n\n${manual}`;

// "What the stem requires of you": this section deliberately keeps its
// second-person contract phrasing inside Mica's otherwise first-person prompt.
// Each statement is pinned here by a phrase, so one cannot be dropped unnoticed.
// The numbers are checked against the stem's own constants where it exports them.
import { OWNER_REASON } from '../../keeper/back';
import { FREE } from '../../immune/protected';
import { CRASH_LIMIT, MUTATION_EXIT, REJECTION_LIMIT, RESTART_DELAY_CAP_MS } from '../../stem/supervisor';
import { ProviderError } from '../../brain/provider';
import { PATIENCE, refusalNote } from '../../brain/retry';
import { buildMessages } from '../../brain/memory';
import { DEFAULT_IMAGES, IMAGE_MAX_BYTES } from '../../body/images';
import { TOOLS } from '../../body/tools';

const mainSource = readFileSync(join(import.meta.dir, '..', '..', 'body', 'main.ts'), 'utf8');

const flat = prompt.replace(/\s+/g, ' ');

test('it names every variable the stem gives the body', () => {
  for (const name of ['GEN', 'JOURNAL', 'WORKSPACE', 'SOUL', 'PEERS', 'INBOX', 'OWNER', 'ID', 'BASE_URL', 'API_KEY', 'MODEL', 'PROVIDER', 'AUTH']) {
    expect(flat).toContain(`\`TENERAL_${name}\``);
  }
});

test('it says ready must be journaled in time, and that only a ready generation may mutate', () => {
  expect(flat).toMatch(/When you start you append a `generation\.ready` event with your own generation id\. Until you have, you may not be silent on stderr for 60 seconds/);
  expect(flat).toMatch(/rolled back at once/);
  expect(flat).toMatch(/Only a ready generation may mutate/);
});

test('it says what each exit code means', () => {
  expect(flat).toContain(`${MUTATION_EXIT} means`);
  expect(flat).toMatch(/must follow a `mutation\.requested` event/);
  expect(flat).toMatch(/0 stops the whole agent until your owner starts it again/);
  expect(flat).toMatch(/Anything else is a crash/);
});

test('it says how crashes are counted and that a rollback is the last step back', () => {
  expect(CRASH_LIMIT).toBe(3);
  expect(REJECTION_LIMIT).toBe(3);
  expect(RESTART_DELAY_CAP_MS).toBe(30_000);
  expect(flat).toMatch(/Three crashes in a row with no reply/);
  expect(flat).toMatch(/ten restarts of one generation with no run of an hour between them/);
  expect(flat).toMatch(/up to 30 seconds/);
  expect(flat).toMatch(/there is no further step back/);
  expect(flat).toMatch(/Asking three times in a row for the same commit, rejected each time, halts everything/);
});

test('it describes the smoke gate and the bare environment the checks run in', () => {
  expect(flat).toMatch(/throwaway journal holding one message/);
  expect(flat).toMatch(/stub model on localhost/);
  expect(flat).toMatch(/`generation\.ready` and then a reply within 30 seconds/);
  expect(flat).toMatch(/cannot answer over that provider's protocol at `TENERAL_BASE_URL` is rejected/);
  expect(flat).toMatch(/fresh checkout of the commit/);
  expect(flat).toMatch(/only `PATH`, `HOME`, `LANG` and `BUN_INSTALL` are passed on, and `TMPDIR` points at a temporary directory made for that run/);
  expect(flat).toMatch(/a file that is not committed fails there/);
  // The smoke run's own additions, and that the owner's other settings are not there.
  expect(flat).toMatch(/three for the provider pointing at the stub and `TENERAL_HEARTBEAT_MINUTES` set to 0/);
  expect(flat).toMatch(/nothing else your owner configured is there/);
});

test('it says that an interrupted gate run decided nothing and is asked for again', () => {
  expect(flat).toMatch(/One at gate `interrupted` is the exception/);
  expect(flat).toMatch(/nothing was decided, and you call `mutate` again for the same commit/);
});

test('it states the probation after a promotion', () => {
  expect(flat).toMatch(/must reply \(journal an `assistant` event\) within 10 minutes or it is rolled back/);
});

test('it says the stem speaks only through three events, and what rewriting their handling costs', () => {
  for (const type of ['mutation.rejected', 'generation.promoted', 'generation.rolledback']) expect(flat).toContain(`\`${type}\``);
  expect(flat).toMatch(/you stop hearing the stem/);
});

test('it says the journal is part of the brain, how to append, and that its file waits for the owner', () => {
  expect(flat).toMatch(/It is part of your brain: `brain\/journal\.ts` holds its event types and the functions that write and read it/);
  expect(flat).toMatch(/Append to it only through `appendEvent`/);
  expect(flat).toMatch(/a commit that changes that file must hold it as the species does, like a change to the stem/);
});

test('it says how to reproduce a start failure by hand', () => {
  expect(prompt).toMatch(/timeout 20 bun body\/main\.ts <\/dev\/null/);
  expect(prompt).toContain('TENERAL_GEN=$(git rev-parse HEAD)');
});

test('it says the owner can send it back to an earlier generation, and how that arrives', () => {
  expect(flat).toContain('`./one back`');
  expect(flat).toMatch(/send you back to an earlier generation/);
  // The reason is quoted as the stem writes it.
  expect(flat).toContain(`"${OWNER_REASON}"`);
  expect(flat).toMatch(/rollback note/);
});

// The model provider: which protocols exist, and whose the sign-in credentials are.
import * as providerCode from '../../brain/provider';
import { PROVIDERS } from '../../brain/providers';
import * as signinCode from '../../brain/signin';

test('it names the wire protocols by the functions that speak them, and says which one is the default', () => {
  expect(new Set(PROVIDERS.map((p) => p.wire))).toEqual(new Set(['chat', 'responses', 'messages']));
  for (const name of ['openAiProvider', 'responsesProvider', 'messagesProvider', 'connect'] as const) {
    expect(typeof providerCode[name]).toBe('function');
    expect(flat).toContain(`\`${name}\``);
  }
  expect(flat).toMatch(/Chat-completions \(`openAiProvider`\) is what an unset or unknown `TENERAL_PROVIDER` gets/);
  expect(flat).toMatch(/streamed and stateless/);
  expect(flat).toMatch(/system prompt goes as the first message, from `developer`/);
  expect(flat).toMatch(/reasoning is not carried from one request to the next/);
  expect(flat).toMatch(/setup \(`keeper\/setup\.ts`\) calls it too/);
});

test('it says that sign-in credentials are the owner\'s, where they live, and that a token stays in memory', () => {
  expect(typeof signinCode.accessToken).toBe('function');
  expect(flat).toMatch(/those credentials are your owner's, not yours/);
  expect(flat).toMatch(/They live in `TENERAL_AUTH`, outside your workspace/);
  expect(flat).toMatch(/`accessToken` in `brain\/signin\.ts`/);
  expect(flat).toMatch(/keep it in memory only/);
  expect(flat).toMatch(/Never put a token in the journal, a file, a message or a command/);
  // And plainly: the shell can read them.
  expect(flat).toMatch(/It can read the files in `TENERAL_AUTH`/);
});

test('it says the smoke run is made as the configured provider, with a key and without the sign-in', () => {
  expect(flat).toMatch(/The stub speaks every wire protocol, and the run is made as the provider your owner configured/);
  expect(flat).toMatch(/`TENERAL_AUTH` is not set in that run/);
  expect(flat).toMatch(/must use that key at `TENERAL_BASE_URL` and never look for a sign-in/);
});

// Organs and notes: what the stem does with each is pinned against the stem's own constants and parser.
import { noteProblem } from '../../brain/journal';
import { MAX_ORGANS, ORGANS_FILE, parseOrgans } from '../../immune/organs';

test('it says what a note is and the rule it exists for', () => {
  expect(flat).toContain("`{ type: 'note', kind, data }`");
  expect(flat).toContain('`data` is any JSON, of any size');
  expect(flat).toContain('The stem stores it and never reads it');
  expect(flat).toContain('must be rebuildable from the journal');
  expect(flat).toContain('in a place named by its schema version');
  expect(noteProblem('memory.fact_v2-x', { any: ['json'] })).toBeNull();
  // The seed body does what the prompt says of it.
  const note = { type: 'note', kind: 'k', data: 'not for the model', v: 1, id: 'n', ts: '2026-11-11T00:00:00.000Z', gen: 'g' } as const;
  expect(JSON.stringify(buildMessages([note], 'S', 200_000))).not.toContain('not for the model');
});

test('it says that the new stem is started by the launcher, which puts a generation back when that stem fails, and that the cage is the owner\'s', () => {
  expect(flat).toMatch(/the stem that judges it is the one running, not the one in the commit/);
  expect(flat).toMatch(/a small launcher, which no mutation changes, starts the stem of your new generation/);
  expect(flat).toMatch(/the launcher puts you back on the generation before/);
  expect(flat).toMatch(/Offer a change to the stem with the care that deserves: it is what checks every individual's next body/);
  expect(flat).toMatch(/`one` \(the script your owner addresses you by: `\.\/one up`, `\.\/one talk`\), the `Dockerfile` and the launcher \(`stem\/launcher\.ts`\) are your owner's install, the cage/);
  expect(flat).toMatch(/Whatever your generation holds of them, the install's own copies are what runs/);
  expect(flat).toMatch(/your owner must update the install/);
});

test('what is in every request whatever is said is watched: no one tool says too much, and the whole does not grow unseen', async () => {
  // The prompt and the list of tools are sent with every request and are never cut to fit. A hard ceiling on their sum
  // was here, and what it did was wrong twice: a tool nobody was told of was never called, and a description was cut
  // short the day it was found that the agent did not use the tool because of its description. A thousand characters
  // are a third of a percent of a request and cost next to nothing where the beginning of a request is cached. What
  // grows unwatched is harder to see: each addition takes from the attention given to the rest. So two things are held.
  const { TOOLS } = await import('../../body/tools');
  // One tool does not say more than this: what needs more is a skill, read when it is called for, or a command that
  // explains itself (`code --help`).
  const TOOL_MAX = 2_000;
  expect(TOOLS.filter((tool) => JSON.stringify(tool.spec).length > TOOL_MAX).map((tool) => tool.spec.name)).toEqual([]);
  // And the whole is not more than a twentieth over what it was when last looked at. When this fails, look at what was
  // added and whether it is needed in every request; then set down the size as it is now, and say in the commit what grew.
  // 2026-12-10: the prompt went from 81,316 to about 53,400 characters, what is needed only to change oneself moved to brain/manual.md.
  // 2026-12-10, later: a section on how the agent speaks, with an example, added about 1.4k.
  // 2026-12-10, evening: the sign for a tool of a kit of one's own and for equipment, about 0.5k.
  // 2026-12-11: what to do instead of each limit, offers to the owner, the agent's own view, how sure it is, coming back with an
  // answer, finding things out and handing work on, about 3k; the pointers to the code (0.7k) moved to the manual. Requests
  // grew from about 240k to 600k characters the same day, so the prompt is a smaller share of each.
  const SEEN = { prompt: 58_600, tools: 33_400 };
  const SLACK = 1.05;
  expect(core.length).toBeLessThanOrEqual(Math.floor(SEEN.prompt * SLACK));
  expect(JSON.stringify(TOOLS.map((tool) => tool.spec)).length).toBeLessThanOrEqual(Math.floor(SEEN.tools * SLACK));
});
