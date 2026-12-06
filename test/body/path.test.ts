import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandDirs, program, withCommands } from '../../body/path';

test('the body puts its own directories of commands first on the PATH', () => {
  expect(withCommands({ PATH: '/usr/bin', HOME: '/h' }, ['/body/bin', '/pkg/.bin'])).toEqual({ PATH: '/body/bin:/pkg/.bin:/usr/bin', HOME: '/h' });
  expect(withCommands({}, ['/body/bin'])).toEqual({ PATH: '/body/bin' });
  expect(withCommands({ HOME: '/h' }, [])).toEqual({ HOME: '/h' });
  // After its own commands come the programs of its packages, then those of its organs: an organ's `bin`, then its root.
  const body = mkdtempSync(join(tmpdir(), 'teneral-code-body-')), organs = mkdtempSync(join(tmpdir(), 'teneral-code-organs-'));
  for (const made of [join(body, 'bin'), join(body, 'node_modules', '.bin'), join(organs, 'clangd', 'bin'), join(organs, 'rg')]) mkdirSync(made, { recursive: true });
  expect(commandDirs({ TENERAL_ORGANS: organs }, body)).toEqual([join(body, 'bin'), join(body, 'node_modules', '.bin'), join(organs, 'clangd', 'bin'), join(organs, 'clangd'), join(organs, 'rg')]);
  // A native program lies in the package made for this machine, which comes before the launchers that would need an install script.
  for (const made of [join(body, 'node_modules', '@ast-grep', 'cli'), join(body, 'node_modules', '@ast-grep', 'cli-linux-x64-gnu')]) mkdirSync(made, { recursive: true });
  expect(commandDirs({}, body)).toEqual([join(body, 'bin'), join(body, 'node_modules', '@ast-grep', 'cli-linux-x64-gnu'), join(body, 'node_modules', '.bin')]);
  rmSync(join(body, 'node_modules', '@ast-grep'), { recursive: true });
  expect(commandDirs({}, body)).toEqual([join(body, 'bin'), join(body, 'node_modules', '.bin')]);
  expect(commandDirs({ TENERAL_ORGANS: join(organs, 'gone') }, join(body, 'gone'))).toEqual([]);
  // A program of the body's own is found before one of the same name in the image.
  writeFileSync(join(organs, 'rg', 'grep'), '#!/bin/sh\n', { mode: 0o755 });
  expect(program('grep', { PATH: process.env.PATH, TENERAL_ORGANS: organs })).toBe(join(organs, 'rg', 'grep'));
  expect(program('no-such-program-anywhere', { PATH: process.env.PATH })).toBeNull();
});
