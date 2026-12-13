import { expect, test } from 'bun:test';
import { scaffoldFiles } from '../../body/kit-tools';

test('a scaffolded tool takes each argument of its example as the kind of value the example gives', () => {
  const files = scaffoldFiles({ name: 'tally', description: 'Counts.', example: { args: { word: 'a', times: 2, loud: true }, returns: 'aa' } });
  const properties = JSON.parse(/properties: (\{.*?\}) \} \},/.exec(files['index.ts']!)![1]!) as Record<string, { type: string }>;
  expect(properties).toEqual({ word: { type: 'string' }, times: { type: 'number' }, loud: { type: 'boolean' } });
});

import { runTests } from '../../body/kit-tools';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('staged kit tests can locate the running project without a sibling checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-stage-'));
  try {
    writeFileSync(join(dir, 'root.test.ts'), `import { expect, test } from 'bun:test';
      test('root', () => expect(process.env.TENERAL_DIR).toBe(${JSON.stringify(join(import.meta.dir, '../..'))}));`);
    const result = await runTests(dir);
    expect(result.code, result.out).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
