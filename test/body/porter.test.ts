import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatService } from '../../body/chat-tools';
import { KIT_API, kitHash, loadKits, writeInstalled } from '../../body/kits';
import { NOTICE, accountsIn, attend } from '../../body/porter';
import { readEvents } from '../../brain/journal';
import { init, paths, supervise } from '../../stem/supervisor';
import { commitAll, makeRepo, writeFiles } from '../helpers';

/** A conversation with the owner: `said` are ids, those of `owners` written by the owner. */
function room(o: { fails?: () => boolean; sends?: () => Promise<void>; stands?: string[] } = {}) {
  const said: string[] = o.stands ?? ['1', '2'], sent: string[] = [], theirs = new Set<string>();
  const service = {
    name: 'parley', limit: 1000, reply: async () => '1',
    history: async () => { if (o.fails?.()) throw new Error('down'); return JSON.stringify({ messages: said.map((id) => ({ message: `parley:${id}`, content: 'x' })) }); },
    noticeTarget: async (id: string) => (theirs.has(id) ? { send: async (text: string) => { await o.sends?.(); sent.push(text); } } : undefined),
  } as unknown as ChatService;
  const over = new AbortController();
  const done = attend({ owners: { parley: ['7'], gone: ['8'] }, service: (name) => (name === 'parley' ? service : undefined), signal: over.signal, lookMs: 5 });
  return { said, sent, theirs, over, done };
}

test('the owner who writes while no agent runs is told so once, and what stood there before is not answered', async () => {
  const r = room();
  r.theirs.add('2');
  await Bun.sleep(40);
  expect(r.sent).toEqual([]);
  // Somebody else's, or the agent's own: the service does not confirm it.
  r.said.push('3');
  await Bun.sleep(40);
  expect(r.sent).toEqual([]);
  r.theirs.add('4').add('5');
  r.said.push('4', '5');
  expect(await r.done).toBe(true);
  expect(r.sent).toEqual([NOTICE]);
});

test('an older message that comes into sight when a newer one is taken back is not taken for a new one', async () => {
  const r = room({ stands: Array.from({ length: 50 }, (_, i) => String(i + 2)) });
  r.theirs.add('1');
  await Bun.sleep(40);
  // The last is taken back, and the window reaches one further into the past.
  r.said.pop(); r.said.unshift('1');
  await Bun.sleep(40);
  expect(r.sent).toEqual([]);
  // All that was seen is gone: what stands there now cannot be told from older ones.
  r.theirs.add('0');
  r.said.splice(0, Infinity, '0');
  await Bun.sleep(40);
  expect(r.sent).toEqual([]);
  r.theirs.add('60'); r.said.push('60');
  expect(await r.done).toBe(true);
  expect(r.sent).toEqual([NOTICE]);
});

test('in a conversation that was empty the first message is new', async () => {
  const r = room({ stands: [] });
  await Bun.sleep(40);
  r.theirs.add('1'); r.said.push('1');
  expect(await r.done).toBe(true);
});

test('a service that is down is looked at again, a line that may have arrived is not sent twice, and the end of the gates ends it', async () => {
  let down = true, tries = 0;
  const r = room({ fails: () => down, sends: async () => { tries += 1; throw new Error('no answer'); } });
  await Bun.sleep(30);
  down = false;
  await Bun.sleep(30);
  r.theirs.add('3'); r.said.push('3');
  expect(await r.done).toBe(true);
  expect(tries).toBe(1);
  const s = room();
  await Bun.sleep(20);
  s.over.abort();
  expect(await s.done).toBe(false);
});

test('the owner\'s accounts are read as the last body left them, and none where there is no such file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'porter-')), 'owners.json');
  expect(accountsIn(file)).toEqual({});
  writeFileSync(file, '{"services":{"zulip":["9"],"parley":[]}}');
  expect(accountsIn(file)).toEqual({ zulip: ['9'] });
});

const BODY = `
import { appendEvent, readEvents } from ${JSON.stringify(join(import.meta.dir, '../../brain/journal.ts'))};
const journal = process.env.TENERAL_JOURNAL, gen = process.env.TENERAL_GEN;
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (before.some((e) => e.type === 'generation.promoted')) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: process.env.TEST_NEXT, motive: 'test' });
process.exit(75);
`;

test('the stem has the owner told while the gates run, by the kit that is installed, with nothing written in the journal, and ends it with them', async () => {
  const { dir } = makeRepo({ 'body/main.ts': BODY });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${BODY}\n// v2` });
  process.env.TEST_NEXT = commitAll(p.candidate, 'v2');
  const talk = join(dir, 'talk'), sent = join(dir, 'sent'), kits = join(p.candidate, '..', 'kits'), kit = join(kits, 'parley');
  mkdirSync(kit, { recursive: true });
  writeFileSync(talk, '"message":"parley:1"\n');
  writeFileSync(join(kit, 'kit.json'), JSON.stringify({ name: 'parley', version: '1.0.0', api: KIT_API, entry: 'index.ts', description: 'A chat of the test.' }));
  writeFileSync(join(kit, 'index.ts'), `import { appendFileSync, readFileSync } from 'node:fs';
    export default ({ core }) => { const line = core.chat({ title: 'Parley', kinds: { direct: 'd', mention: 'm', channel: 'c', edit: 'e' }, channels: 'rooms', service: { limit: 2000, reply: async () => '1',
      history: async (_c, where) => { appendFileSync(${JSON.stringify(`${sent}.looks`)}, where.user + ' ' + process.pid + '\\n'); return readFileSync(${JSON.stringify(talk)}, 'utf8'); },
      noticeTarget: async (id) => (line.isOwner('7') && !line.isOwner('8') ? { send: async (text) => { appendFileSync(${JSON.stringify(sent)}, id + ' ' + text); } } : undefined) } });
      return { sensors: [() => { appendFileSync(${JSON.stringify(sent)}, 'A SENSOR WAS STARTED'); return () => {}; }] }; };`);
  writeInstalled(kits, { parley: { version: '1.0.0', source: 'test', commit: 'c', sha256: kitHash(kit) } });
  // As a body had laid it out before.
  await loadKits(kits, { workspace: p.candidate, journal: p.journal }, [], async () => ({ default: {} }));
  writeFileSync(join(p.owner, '..', 'owners.json'), '{"services":{"parley":["7"]}}');
  let during = 0, after = 0;
  const outcome = await supervise({
    root: dir, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {}, stderr: () => {},
    porterCmd: ['bun', join(import.meta.dir, '../../body/porter.ts')],
    gates: async () => {
      during = readEvents(p.journal).length;
      const until = async (seen: () => boolean) => { for (let i = 0; i < 1500 && !seen(); i++) await Bun.sleep(10); };
      await until(() => existsSync(`${sent}.looks`));
      appendFileSync(talk, '"message":"parley:2"\n');
      await until(() => existsSync(sent));
      after = readEvents(p.journal).length;
      return { ok: true, gate: 'all', output: '' };
    },
  });
  expect(outcome).toBe('stopped');
  expect(readFileSync(sent, 'utf8')).toBe(`2 ${NOTICE}`);
  expect(after).toBe(during);
  const [user, pid] = readFileSync(`${sent}.looks`, 'utf8').split('\n')[0]!.split(' ');
  expect(user).toBe('7');
  // Nothing of it is left.
  expect(() => process.kill(Number(pid), 0)).toThrow();
}, 40_000);

test('a porter that fails, or is still at it when the gates are done, changes nothing of the mutation', async () => {
  for (const porter of ['throw new Error("broken")', 'setInterval(() => {}, 1000)']) {
    const { dir } = makeRepo({ 'body/main.ts': BODY, 'body/porter.ts': porter });
    init(dir);
    const p = paths(dir);
    writeFiles(p.candidate, { 'body/main.ts': `${BODY}\n// v2` });
    process.env.TEST_NEXT = commitAll(p.candidate, 'v2');
    expect(await supervise({ root: dir, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {}, stderr: () => {}, gates: async () => { await Bun.sleep(300); return { ok: true, gate: 'all', output: '' }; } })).toBe('stopped');
    expect(readEvents(p.journal).map((e) => e.type)).toContain('generation.promoted');
  }
}, 40_000);

/** The processes that run with `marker` in their environment; one that ended and was not collected does not run. */
const running = (marker: string): string[] => readdirSync('/proc').filter((pid) => {
  try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, 'latin1').includes(marker) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'latin1')); } catch { return false; }
});

test.skipIf(!existsSync('/proc/self/environ'))('a porter whose stem is killed ends too, at once after it was started and later', async () => {
  for (const lives of [0, 700]) {
    const dir = mkdtempSync(join(tmpdir(), 'porter-')), marker = `PORTER_TEST=${dir}`;
    mkdirSync(join(dir, 'owner'));
    writeFileSync(join(dir, 'owners.json'), '{"services":{"parley":["7"]}}');
    const stem = Bun.spawn([process.execPath, '-e', `
      const { startPorter } = await import(${JSON.stringify(join(import.meta.dir, '../../stem/supervisor.ts'))});
      const stop = startPorter(['bun', ${JSON.stringify(join(import.meta.dir, '../../body/porter.ts'))}], ${JSON.stringify(dir)}, { ...process.env, PORTER_TEST: ${JSON.stringify(dir)}, TENERAL_OWNER: ${JSON.stringify(join(dir, 'owner'))}, TENERAL_WORKSPACE: ${JSON.stringify(join(dir, 'w'))} }, () => {});
      if (stop === null) process.exit(3);
      await Bun.sleep(${lives});
      process.kill(process.pid, 'SIGKILL');`], { stdout: 'ignore', stderr: 'inherit' });
    if (lives > 0) { for (let i = 0; i < 300 && running(marker).length === 0; i++) await Bun.sleep(10); expect(running(marker)).toHaveLength(1); }
    await stem.exited;
    expect(stem.exitCode).not.toBe(3);
    for (let i = 0; i < 500 && running(marker).length > 0; i++) await Bun.sleep(10);
    expect(running(marker)).toEqual([]);
  }
}, 20_000);
