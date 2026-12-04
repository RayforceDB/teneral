import { afterAll } from 'bun:test';
import { lstatSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkValidationSpace, validationMinimum } from '../immune/validation-space';
import { beginValidation, removeTree } from '../immune/validation';

// Bun rewrites process.argv during discovery. Only exempt a single named test
// file, never a directory scan. If the original argv is unavailable, check.
function focused(): boolean {
  try {
    const [, command, file, ...rest] = readFileSync('/proc/self/cmdline', 'utf8').split('\0').slice(0, -1);
    return command === 'test' && !!file && (file.startsWith('./') || file.startsWith('/')) && /\.test\.[jt]sx?$/.test(file)
      && statSync(file).isFile() && (!rest.length || (rest.length === 2 && ['-t', '--test-name-pattern'].includes(rest[0]!)));
  } catch { return false; }
}
// Old gates pass a path hint. It is not proof of admission.
delete process.env.TENERAL_ADMITTED_TEST_TMP;
const configured = process.env.TENERAL_VALIDATION_MIN_BYTES;
const run = focused() ? (() => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-test-'));
  const id = statSync(dir, { bigint: true });
  return { dir, finish() {
    const now = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!now) return;
    if (now.dev !== id.dev || now.ino !== id.ino) throw Error(`test scratch replaced: ${dir}`);
    removeTree(dir, `${id.dev}:${id.ino}`);
  } };
})() : beginValidation(tmpdir(), { minimum: validationMinimum(configured), admit: parent => checkValidationSpace(parent, configured) });
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = run.dir;
afterAll(run.finish);
