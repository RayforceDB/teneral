import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { MODEL_CHARS } from '../../body/kit-core';
import { COSTS, KITS_ASKING, KIT_ASKED_KIND, costStart, costStep } from '../../brain/costs-table';
import { bench } from './kit-bench';

test('a kit asks the model a narrow question of its own, and what it cost is journaled under the kits\' name', async () => {
  const seen: string[] = [];
  const b = bench('asker', {}, { model: (system, prompt) => { seen.push(`${system} | ${prompt}`); return 'are'; } });
  try {
    expect(await b.core.model({ system: 'Solve the exercise. Answer with the word alone.', prompt: 'We ___ in Spain.' })).toBe('are');
    expect(seen).toEqual(['Solve the exercise. Answer with the word alone. | We ___ in Spain.']);
    expect(b.notes(KIT_ASKED_KIND)).toEqual([{ kit: 'asker', usage: { input: 10, output: 5 } }]);
    const noted = b.events().find((e) => e.type === 'note' && e.kind === KIT_ASKED_KIND)!;
    expect(costStep(costStart(), noted)).toMatchObject({ name: KITS_ASKING, input: 10, output: 5, requests: 1 });
    expect(COSTS).toBe('costs');
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

test('a request that is nothing, or more than a request holds, is refused before the model is asked', async () => {
  let asked = 0;
  const b = bench('asker', {}, { model: () => { asked += 1; return ''; } });
  try {
    await expect(b.core.model({ system: 's', prompt: '  ' })).rejects.toThrow('asks the model nothing');
    await expect(b.core.model({ system: 's', prompt: 'x'.repeat(MODEL_CHARS) })).rejects.toThrow('too much at once');
    expect(asked).toBe(0);
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

test('where there is no model a kit that asks is told so', async () => {
  const b = bench('asker', {});
  try { await expect(b.core.model({ system: 's', prompt: 'p' })).rejects.toThrow('asks the model where there is none'); }
  finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});
