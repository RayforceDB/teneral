import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configured, describe, watchConfiguration, withProvider } from '../../stem/configuration';

const root = (): string => mkdtempSync(join(tmpdir(), 'teneral-config-'));
const KEYED = 'TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_API_KEY=k\n';

test('what .env says of the provider is read as Docker reads it, and nothing else in it is', () => {
  const dir = root();
  expect(configured(dir)).toBeNull();
  writeFileSync(join(dir, '.env'), `# mine\n${KEYED}TENERAL_MODEL= m 1 \nTENERAL_HEARTBEAT_MINUTES=5\nOTHER=x\n#TENERAL_MODEL=no\n`);
  expect(configured(dir)).toEqual({ TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'm 1' });
  // A name with nothing after it is a variable that is not set.
  writeFileSync(join(dir, '.env'), 'TENERAL_API_KEY=\nTENERAL_MODEL=m\n');
  expect(configured(dir)).toEqual({ TENERAL_MODEL: 'm' });
});

test('an environment is given the provider whole: what the new one does not name is taken out', () => {
  const env = { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'u', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.1-sol', OTHER: 'kept' };
  expect(withProvider(env, { TENERAL_PROVIDER: 'chatgpt', TENERAL_MODEL: 'gpt-6.2-sol' })).toEqual({ TENERAL_PROVIDER: 'chatgpt', TENERAL_MODEL: 'gpt-6.2-sol', OTHER: 'kept' });
  expect(env.TENERAL_API_KEY).toBe('k');
  expect(describe({ TENERAL_PROVIDER: 'chatgpt', TENERAL_MODEL: 'gpt-6.2-sol' })).toBe('gpt-6.2-sol (ChatGPT plan)');
  expect(describe({ TENERAL_PROVIDER: 'openai', TENERAL_API_KEY: 'secret', TENERAL_BASE_URL: 'https://private.test', TENERAL_MODEL: 'gpt-6.2-sol' })).toBe('gpt-6.2-sol (OpenAI API key)');
});

test('a change to the provider in .env is taken up once, into the environment given', () => {
  const dir = root();
  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.1-sol\n`);
  const env: Record<string, string | undefined> = { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.1-sol', TENERAL_HEARTBEAT_MINUTES: '5' };
  const said: string[] = [];
  const watch = watchConfiguration(dir, env, (line) => said.push(line));
  expect(watch.take()).toBeNull();
  expect(env.TENERAL_MODEL).toBe('gpt-6.1-sol');

  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.2-sol\nTENERAL_HEARTBEAT_MINUTES=9\n`);
  expect(watch.take()).toEqual({ TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.2-sol' });
  expect(env).toEqual({ TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.2-sol', TENERAL_HEARTBEAT_MINUTES: '5' });
  expect(watch.take()).toBeNull();

  // Another setting changed, and none of the provider's: nothing to take up.
  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.2-sol\nTENERAL_HEARTBEAT_MINUTES=1\n`);
  expect(watch.take()).toBeNull();
  expect(said).toEqual([]);
});

test('a .env that an agent could not be started with changes nothing, and is said once', () => {
  const dir = root();
  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.1-sol\n`);
  const env: Record<string, string | undefined> = { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.1-sol' };
  const before = { ...env };
  const said: string[] = [];
  const watch = watchConfiguration(dir, env, (line) => said.push(line));

  // A sign-in provider with no sign-in stored, and a key provider with its key taken out.
  writeFileSync(join(dir, '.env'), 'TENERAL_PROVIDER=chatgpt\nTENERAL_MODEL=gpt-6.2-sol\n');
  expect(watch.take()).toBeNull();
  expect(watch.take()).toBeNull();
  writeFileSync(join(dir, '.env'), 'TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_MODEL=gpt-6.2-sol\n');
  expect(watch.take()).toBeNull();
  expect(env).toEqual(before);
  expect(said).toHaveLength(2);
  expect(said[0]).toContain('the sign-in stored in');
  expect(said[1]).toContain('not configured: TENERAL_API_KEY');
  expect(said.join('\n')).not.toContain('https://api.test');

  // Put back as it was: the agent already runs with that, and is not started again for it.
  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.1-sol\n`);
  expect(watch.take()).toBeNull();
  // The file gone is no change either.
  rmSync(join(dir, '.env'));
  expect(watch.take()).toBeNull();
  expect(env).toEqual(before);
});

test('a container started again with the variables it was made with begins with what .env says now', () => {
  const dir = root();
  writeFileSync(join(dir, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.2-sol\n`);
  // What the container was made with, before the owner changed the file.
  const env: Record<string, string | undefined> = { TENERAL_PROVIDER: 'chatgpt', TENERAL_MODEL: 'gpt-6.1-sol', TENERAL_HEARTBEAT_MINUTES: '5' };
  const said: string[] = [];
  const watch = watchConfiguration(dir, env, (line) => said.push(line));
  expect(env).toEqual({ TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.2-sol', TENERAL_HEARTBEAT_MINUTES: '5' });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain('the agent starts with what .env says');
  expect(said[0]).not.toContain('https://api.test');
  // Already taken: nothing to start the body again for.
  expect(watch.take()).toBeNull();

  // A file an agent could not be started with leaves what the container has, and a later whole one is taken up.
  const other = root();
  writeFileSync(join(other, '.env'), 'TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_MODEL=gpt-6.2-sol\n');
  const kept: Record<string, string | undefined> = { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'gpt-6.1-sol' };
  const told: string[] = [];
  const later = watchConfiguration(other, kept, (line) => told.push(line));
  expect(kept.TENERAL_MODEL).toBe('gpt-6.1-sol');
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('not configured: TENERAL_API_KEY');
  expect(later.take()).toBeNull();
  writeFileSync(join(other, '.env'), `${KEYED}TENERAL_MODEL=gpt-6.2-sol\n`);
  expect(later.take()).toMatchObject({ TENERAL_MODEL: 'gpt-6.2-sol' });
  expect(kept.TENERAL_MODEL).toBe('gpt-6.2-sol');
});

test('an invalid daily cap stops startup before supervision and tells the owner how to fix it', () => {
  const dir = root();
  try {
    for (const args of [[], ['--check']]) {
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir, '../../stem/main.ts'), ...args], { cwd: dir,
        env: { TENERAL_ROOT: dir, TENERAL_OWN_TOKENS_DAY: 'private-invalid-value' } });
      expect(p.exitCode).toBe(1);
      expect(p.stderr.toString()).toContain('TENERAL_OWN_TOKENS_DAY must be');
      expect(p.stderr.toString()).toContain('unset it for no cap');
      expect(p.stderr.toString()).not.toContain('private-invalid-value');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const limit of [undefined, '45000']) test(`leaving Anthropic reconciles the destination ceiling: ${limit ?? 'absent'}`, () => {
  const dir = root();
  try {
    const env: Record<string, string | undefined> = {};
    const file = join(dir, '.env');
    writeFileSync(file, 'TENERAL_PROVIDER=anthropic\nTENERAL_API_KEY=k\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_MODEL=fixture\nTENERAL_CONTEXT_CHARS=90000\n');
    const watch = watchConfiguration(dir, env);
    expect(env.TENERAL_CONTEXT_CHARS).toBe('90000');
    writeFileSync(file, `${KEYED}TENERAL_MODEL=gpt-5.4\n${limit ? `TENERAL_CONTEXT_CHARS=${limit}\n` : ''}`);
    expect(watch.take()?.TENERAL_PROVIDER).toBe('openai');
    expect(env.TENERAL_CONTEXT_CHARS).toBe(limit);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
