import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from '../../immune/validation';

// Plain directories and files on one filesystem. Only fdinfo is synthetic.
for (const [where, info, message] of [
  ['root', 'mnt_id:\t42', 'mount boundary'],
  ['child', 'mnt_id:\t42', 'mount boundary'],
  ['file', 'mnt_id:\t42', 'mount boundary'],
  ['parent', '', 'unknown cleanup mount'],
  ['child', 'mnt_id:\t?', 'unknown cleanup mount'],
  ['file', 'mnt_id:\t41\nmnt_id:\t41', 'unknown cleanup mount'],
] as const) test(`cleanup refuses ${where} with ${JSON.stringify(info)}`, () => {
  const parent = mkdtempSync(join(tmpdir(), 'mount-check-'));
  const root = join(parent, 'root'), child = join(root, 'child'), file = join(child, 'file');
  const target = ({ parent, root, child, file })[where];
  try {
    mkdirSync(child, { recursive: true });
    writeFileSync(file, 'kept');
    if (target !== file) chmodSync(target, 0o500);
    expect(() => removeTree(root, undefined, fd =>
      readlinkSync(`/proc/self/fd/${fd}`) === target ? info : 'mnt_id:\t41')).toThrow(message);
    if (target !== file) expect(statSync(target).mode & 0o777).toBe(0o500);
    expect(readFileSync(file, 'utf8')).toBe('kept');
  } finally {
    if (target !== file) chmodSync(target, 0o700);
    rmSync(parent, { recursive: true });
  }
});
