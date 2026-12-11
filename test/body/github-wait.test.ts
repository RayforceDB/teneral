import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitTreeOf, kitHash, writeInstalled } from '../../body/kits';
import { expect, test } from 'bun:test';
import type { Intention } from '../../brain/known';
import { configuration, pinnedGithub, waitWorker } from '../../body/github-wait';

const repository = 'Example/Project', sha = 'a'.repeat(40), branch = 'topic/test';
function intention(revision: string): Intention {
  return { text: 'wait', id: 'one', mark: 'mark', at: '', waits: false, put: false, puts: 0,
    work: { status: 'waiting', next: '', attempts: 0, resumeAt: 0, awaitedRevision: revision, awaitedCommit: { branch, sha, repository } } };
}
const repos = configuration({ species: () => null, setting: key => key === 'repositories' ? repository : undefined });
test('query only a configured active wait; restart skips delivered revision, not a later revision', async () => {
  let current = intention('r1');
  const history: string[] = [], queries: string[] = [];
  const worker = () => waitWorker(repos, () => [current], () => history, s => history.push(s), async (repo, ref) => { queries.push(`${repo}:${ref}`); return sha; });
  const first = worker();
  current.waits = true;
  await first.poll();
  current.waits = false;
  current.work!.awaitedCommit!.repository = 'other/repository';
  await first.poll();
  expect(queries).toEqual([]);
  current = intention('r1');
  await first.poll();
  first.stop();
  const next = worker();
  await next.poll();
  expect(queries).toEqual([`${repository}:${branch}`]);
  current = intention('r2');
  await next.poll();
  expect(history.map(s => JSON.parse(s.split('\n').at(-1)!).revision)).toEqual(['r1', 'r2']);
});
test('in-flight revisions, closed work and stopped workers cannot deliver stale tips', async () => {
  for (const change of ['revision', 'close', 'stop']) {
    let current = [intention('r1')];
    const result = Promise.withResolvers<string>();
    const notices: string[] = [];
    const worker = waitWorker(repos, () => current, () => [], s => notices.push(s), () => result.promise);
    const running = worker.poll();
    if (change === 'revision') current = [intention('r2')];
    if (change === 'close') current = [];
    if (change === 'stop') worker.stop();
    result.resolve(sha);
    await running;
    expect(notices).toEqual([]);
  }
});

test('a different tip on the correct ref does not wake the task', async () => {
  const wakes: string[] = [];
  const worker = waitWorker(repos, () => [intention('r1')], () => [], text => wakes.push(text), async () => 'b'.repeat(40));
  await worker.poll();
  expect(wakes).toEqual([]);
});

test('species adds only its exact branch unless the repository was explicitly listed', async () => {
  const current = intention('r1');
  let explicit: string | undefined;
  const scope = () => configuration({ setting: () => explicit, species: () => ({ url: `https://github.com/${repository.toUpperCase()}.git`, branch: 'main' }) });
  const queries: string[] = [];
  const worker = waitWorker((r,b) => scope()(r,b), () => [current], () => [], () => {}, async (_, b) => { queries.push(b); return null; });
  await worker.poll();
  current.work!.awaitedCommit!.branch = 'main';
  await worker.poll();
  explicit = repository;
  current.work!.awaitedCommit!.branch = branch;
  await worker.poll();
  expect(queries).toEqual(['main', branch]);
});

test('dropping, replacing or changing the installed kit discards an outstanding answer and prevents another lookup', async () => {
  for (const change of ['drop', 'source', 'commit', 'tree', 'hash']) {
    const dir = mkdtempSync(join(tmpdir(), 'wait-kit-')), kit = join(dir, 'github');
    try {
      mkdirSync(kit);
      writeFileSync(join(kit, 'kit.json'), '{}');
      const record = { version: 'test', source: 'species-fixture', commit: 'a'.repeat(40), sha256: kitHash(kit) };
      const pin = { commit: record.commit, trees: { github: gitTreeOf(kit) } };
      writeInstalled(dir, { github: record });
      const answer = Promise.withResolvers<string>();
      let calls = 0;
      const notices: string[] = [];
      const worker = waitWorker(() => pinnedGithub(dir, pin, record.source, record.sha256), () => [intention('r1')], () => [], s => notices.push(s), () => { calls++; return answer.promise; });
      const running = worker.poll();
      expect(calls).toBe(1);
      if (change === 'tree') writeFileSync(join(kit, 'kit.json'), '{"updated":true}');
      else writeInstalled(dir, change === 'drop' ? {} : { github: { ...record, [change === 'hash' ? 'sha256' : change]: 'other' } });
      answer.resolve(sha);
      await running;
      await worker.poll();
      expect(calls).toBe(1);
      expect(notices).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
