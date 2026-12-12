import { configuredBudget } from '../../body/adaptive-budget';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelCommand, switchModel } from '../../keeper/model';
import { watchConfiguration } from '../../stem/configuration';
import { startFakeOpenAi, type FakeOpenAi } from '../brain/fakeopenai';

let fake: FakeOpenAi;
let root: string;
beforeEach(async () => {
  fake = await startFakeOpenAi();
  root = mkdtempSync(join(tmpdir(), 'teneral-model-'));
});
afterEach(() => fake.stop());

const dotEnv = () => readFileSync(join(root, '.env'), 'utf8');
// The fake provider's models are in no table of windows, so the owner's ceiling stands in the file, as it must for any such model.
const CEILING = 'TENERAL_CONTEXT_CHARS=90000\n';
const configure = (model: string, key = 'sk-fake-key', ceiling = CEILING): string => {
  const text = `TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=${fake.api}\nTENERAL_API_KEY=${key}\nTENERAL_MODEL=${model}\n${ceiling}# mine\nTENERAL_HEARTBEAT_MINUTES=5\n`;
  writeFileSync(join(root, '.env'), text, { mode: 0o600 });
  return text;
};
const asked = () => fake.seen.filter((r) => r.path === '/v1/responses').map((r) => (r.body as { model?: string }).model);

test('/model says which model and provider are configured, and how to change them; never the key or the address', async () => {
  expect(await modelCommand(root, '')).toEqual(['There is no .env in this install, so the model is whatever the agent was started with, and cannot be changed from here.']);
  configure('fake-key-large');
  const said = (await modelCommand(root, '')).join('\n');
  expect(said).toContain('Model: fake-key-large\nProvider: OpenAI API key\n');
  expect(said).toContain('/model <name> changes the model');
  expect(said).toContain('./one setup');
  expect(said).not.toContain('sk-fake-key');
  expect(said).not.toContain(fake.api);
  expect(fake.seen).toEqual([]);
});

test('/model list asks the provider, with the key the agent uses, and marks the model in use', async () => {
  configure('fake-key-small');
  expect(await modelCommand(root, 'list')).toEqual(['Models the provider lists for you:', '  fake-key-large', '  fake-key-small  (the one in use)', '/model <name> changes to one of them.']);
  configure('fake-key-small', 'sk-wrong');
  expect((await modelCommand(root, 'list')).join('\n')).toMatch(/^The provider gave no list of models\. .*\/model <name> takes any name\.$/);
});

test('/model <name> tests the model with the agent\'s own key, then writes it to .env, where the stem finds it; the rest of the file stays', async () => {
  configure('fake-key-large');
  const env: Record<string, string | undefined> = {};
  const stem = watchConfiguration(root, env);
  const done = await switchModel(root, ' fake-key-small ');
  expect(done.changed).toBe(true);
  expect(done.lines[0]).toBe('fake-key-small passed the test at OpenAI API key:');
  expect(done.lines.at(-1)).toBe('.env now says TENERAL_MODEL=fake-key-small. The agent\'s body is started again with it within a few seconds; a turn in progress begins again.');
  expect(done.lines.join('\n')).not.toContain('sk-fake-key');
  // Both requests of the test, to the model asked for.
  expect(asked()).toEqual(['fake-key-small', 'fake-key-small']);
  expect(dotEnv()).toBe(`TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=${fake.api}\nTENERAL_API_KEY=sk-fake-key\nTENERAL_MODEL=fake-key-small\n${CEILING}# mine\nTENERAL_HEARTBEAT_MINUTES=5\n`);
  expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600);
  expect(stem.take()).toMatchObject({ TENERAL_MODEL: 'fake-key-small' });
  expect(env.TENERAL_MODEL).toBe('fake-key-small');

  // Asked for again: nothing to test and nothing to write.
  expect(await modelCommand(root, 'fake-key-small')).toEqual(['fake-key-small is the model already.']);
  expect(asked()).toHaveLength(2);
});

test('a model that does not pass the test changes nothing', async () => {
  const before = configure('fake-key-large');
  // Answers in words when asked to call a tool.
  fake.replies.push({ text: 'ready' }, { text: 'no tools here' });
  const wordy = await switchModel(root, 'fake-key-small');
  expect(wordy.changed).toBe(false);
  expect(wordy.lines.join('\n')).toMatch(/did not pass the test[^]*answered in words instead[^]*Nothing was changed: the agent goes on with fake-key-large\./);
  // Refused by the provider.
  fake.replies.push({ status: 404, body: { error: { message: 'no such model' } } });
  const refused = await switchModel(root, 'not-a-model');
  expect(refused.changed).toBe(false);
  expect(refused.lines.join('\n')).toMatch(/status 404: .*no such model/);
  expect(dotEnv()).toBe(before);
});

test('a key that is refused, or a name that cannot stand in .env, changes nothing and shows no secret', async () => {
  const before = configure('fake-key-large', 'sk-wrong-key');
  const refused = await switchModel(root, 'fake-key-small');
  expect(refused.changed).toBe(false);
  expect(refused.lines.join('\n')).toContain('status 401');
  expect(refused.lines.join('\n')).not.toContain('sk-wrong-key');
  expect((await switchModel(root, '""')).lines).toEqual(['That is not a model\'s name: nothing was entered.']);
  // A sign-in provider with no sign-in stored: nothing to test with.
  writeFileSync(join(root, '.env'), 'TENERAL_PROVIDER=chatgpt\nTENERAL_MODEL=a\n');
  expect((await switchModel(root, 'gpt-6.2-sol')).lines.join('\n')).toMatch(/not configured for its provider \(the sign-in stored in .*\)\. \.\/one setup/);
  expect(dotEnv()).toBe('TENERAL_PROVIDER=chatgpt\nTENERAL_MODEL=a\n');
  expect(before).toContain('sk-wrong-key');
});

test('changing the provider configuration during testing leaves the newer file intact', async () => {
  const before = configure('fake-key-large');
  const rotated = before.replace('sk-fake-key', 'sk-rotated-dummy');
  let requested = 0;
  const send = (async (...args: Parameters<typeof fetch>) => {
    if (++requested === 1) writeFileSync(join(root, '.env'), rotated);
    return fetch(...args);
  }) as typeof fetch;
  const result = await switchModel(root, 'fake-key-small', { fetch: send });
  expect(asked()).toEqual(['fake-key-small', 'fake-key-small']);
  expect(result.changed).toBe(false);
  expect(result.lines.join(' ')).toContain('changed while the model was being tested');
  expect(dotEnv()).toBe(rotated);
});

test('/model refuses a model whose window teneral does not know, before any test and before .env is written, unless the owner gave a ceiling', async () => {
  // As it was: the model answered the test, .env was written, and the body then could not be started with it.
  const before = configure('fake-key-large', 'sk-fake-key', '');
  const refused = await switchModel(root, 'fake-key-small');
  expect(refused.changed).toBe(false);
  expect(refused.lines).toEqual([
    'teneral does not know the context window of fake-key-small, and .env gives no usable TENERAL_CONTEXT_CHARS: the agent\'s body could not be started with it.',
    'Nothing was tested and nothing was changed: the agent goes on with fake-key-large.',
    'To use it, add TENERAL_CONTEXT_CHARS=<the most characters one request may hold> to .env and say /model fake-key-small again, or take a version of teneral that knows this model.',
  ]);
  expect(fake.seen).toHaveLength(0);
  expect(dotEnv()).toBe(before);
  // With the ceiling in the file the same word goes through, and the stem takes up the model and the ceiling together.
  configure('fake-key-large');
  const env: Record<string, string | undefined> = {};
  const stem = watchConfiguration(root, env);
  expect((await switchModel(root, 'fake-key-small')).changed).toBe(true);
  expect(stem.take()).toMatchObject({ TENERAL_MODEL: 'fake-key-small', TENERAL_CONTEXT_CHARS: '90000' });
  expect(env.TENERAL_CONTEXT_CHARS).toBe('90000');
});

test('Anthropic /model requires a usable ceiling for an unknown model and reloads it with the model', async () => {
  const before = configure('claude-haiku-4-5-20251001', 'sk-fake-key', '').replace('PROVIDER=openai', 'PROVIDER=anthropic');
  const file = join(root, '.env');
  writeFileSync(file, before);
  const env: Record<string, string | undefined> = {};
  const watch = watchConfiguration(root, env);
  for (const suffix of ['', 'TENERAL_CONTEXT_CHARS=0\n', 'TENERAL_CONTEXT_CHARS=1.5\n']) {
    writeFileSync(file, before + suffix);
    expect((await switchModel(root, 'typed-new')).changed).toBe(false);
    expect(dotEnv()).toBe(before + suffix);
  }
  expect(fake.seen).toHaveLength(0);
  writeFileSync(file, before + 'TENERAL_CONTEXT_CHARS=90000\n');
  expect((await switchModel(root, 'typed-new')).changed).toBe(true);
  expect(watch.take()).toMatchObject({ TENERAL_MODEL: 'typed-new', TENERAL_CONTEXT_CHARS: '90000' });
  expect(configuredBudget([], env)).toMatchObject({ windowTokens: null, budgetChars: 90000 });
});

test('Anthropic /model does not overwrite a ceiling removed during the provider test', async () => {
  const before = configure('claude-haiku-4-5-20251001', 'sk-fake-key', '').replace('PROVIDER=openai', 'PROVIDER=anthropic');
  const file = join(root, '.env');
  writeFileSync(file, before + 'TENERAL_CONTEXT_CHARS=90000\n');
  const send = (async (...args) => {
    writeFileSync(file, before);
    return fetch(...args);
  }) as typeof fetch;
  expect((await switchModel(root, 'typed-new', { fetch: send })).changed).toBe(false);
  expect(dotEnv()).toBe(before);
});
