import { expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dropGateTree } from '../../immune/gates';
import { git } from '../../immune/run';
import { makeRepo } from '../helpers';

for (const missing of [false, true]) {
  test(`dropping a ${missing ? 'missing' : 'present'} gate preserves a same-basename worktree and unrelated stale registration`, () => {
    const { dir, seed } = makeRepo({});
    try {
      const name = `gate-${seed.slice(0, 12)}`;
      const other = join(dir, 'other', name);
      const gate = join(dir, '.teneral', name);
      const stale = join(dir, 'candidate');
      // The other checkout gets the unsuffixed registration first.
      for (const tree of [other, gate, stale]) git(dir, 'worktree', 'add', '--detach', tree, seed);
      const gateAdmin = git(gate, 'rev-parse', '--absolute-git-dir');
      const staleAdmin = git(stale, 'rev-parse', '--absolute-git-dir');
      rmSync(stale, { recursive: true });
      if (missing) rmSync(gate, { recursive: true });

      dropGateTree(dir, gate);

      expect(existsSync(gate)).toBe(false);
      expect(existsSync(gateAdmin)).toBe(false);
      expect(git(other, 'rev-parse', 'HEAD')).toBe(seed);
      expect(existsSync(staleAdmin)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
