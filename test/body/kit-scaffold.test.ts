import { expect, test } from 'bun:test';
import { scaffoldFiles } from '../../body/kit-tools';

test('a scaffolded tool takes each argument of its example as the kind of value the example gives', () => {
  const files = scaffoldFiles({ name: 'tally', description: 'Counts.', example: { args: { word: 'a', times: 2, loud: true }, returns: 'aa' } });
  const properties = JSON.parse(/properties: (\{.*?\}) \} \},/.exec(files['index.ts']!)![1]!) as Record<string, { type: string }>;
  expect(properties).toEqual({ word: { type: 'string' }, times: { type: 'number' }, loud: { type: 'boolean' } });
});
