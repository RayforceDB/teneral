import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bringModel, modelPin, modelState, pinId, pinMark, type ModelPin } from '../../brain/model';
import { modelDir, modelMark } from '../../brain/vectors';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const FILES: Record<string, string> = { 'config.json': '{"hidden_size":4}', 'tokenizer.json': '{"tokens":[]}', 'model.safetensors': 'weights '.repeat(200) };
const pinOf = (files = FILES): ModelPin => modelPin({
  name: 'someone/a-model',
  files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, { url: `https://models.test/${name}`, sha256: sha(text), bytes: Buffer.byteLength(text) }])),
})!;
const install = (): string => join(mkdtempSync(join(tmpdir(), 'model-')), 'memory', 'journal.jsonl');
/** A publisher that serves `files`, and says what it was asked for. */
const serving = (files: Record<string, string>, asked: string[] = []) => Object.assign((async (url: string | URL) => {
  const name = String(url).split('/').at(-1)!;
  asked.push(name);
  return name in files ? new Response(files[name]) : new Response('no', { status: 404 });
}) as unknown as typeof fetch, { asked });

test('the seed pins a model: every file by an https address, its hash and its size, and a model is known by its config.json', () => {
  const pin = modelPin()!;
  expect(pin.name).toBe('intfloat/multilingual-e5-small');
  expect(Object.keys(pin.files).sort()).toEqual(['config.json', 'model.safetensors', 'tokenizer.json']);
  for (const file of Object.values(pin.files)) {
    expect(file.url.startsWith('https://')).toBe(true);
    // An address by revision: what lies there cannot change under the hash.
    expect(file.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
  }
  expect(modelPin({})).toBeNull();
  expect(() => modelPin({ name: 'x', files: { 'weights.bin': { url: 'https://a.test/w', sha256: 'a'.repeat(64), bytes: 1 } } })).toThrow(/config\.json/);
  expect(() => modelPin({ name: 'x', files: { 'config.json': { url: 'http://a.test/c', sha256: 'a'.repeat(64), bytes: 1 } } })).toThrow(/https/);
  expect(() => modelPin({ name: 'x', files: { '../config.json': { url: 'https://a.test/c', sha256: 'a'.repeat(64), bytes: 1 }, 'config.json': { url: 'https://a.test/c', sha256: 'a'.repeat(64), bytes: 1 } } })).toThrow(/plain file name/);
});

test('an agent with no model fetches the pinned one, and it lies beside the journal only whole and with the pinned hashes', async () => {
  const journal = install(), pin = pinOf();
  expect(modelState(journal, pin, {})).toBe('wanted');
  const said: string[] = [];
  expect(await bringModel(journal, pin, { fetch: serving(FILES), log: (line) => said.push(line) }, {})).toBe('here');
  for (const [name, text] of Object.entries(FILES)) expect(readFileSync(join(modelDir(journal), name), 'utf8')).toBe(text);
  // Nothing but the model's own files lies in its directory: the vectors know a model by them.
  expect(readdirSync(modelDir(journal)).sort()).toEqual(Object.keys(FILES).sort());
  expect(readFileSync(pinMark(journal), 'utf8').trim()).toBe(pinId(pin));
  expect(modelState(journal, pin, {})).toBe('here');
  expect(said.at(-1)).toContain('is here');
  // Asked again, nothing is fetched.
  const again = serving(FILES);
  expect(await bringModel(journal, pin, { fetch: again }, {})).toBe('here');
  expect(again.asked).toEqual([]);
});

test('a file that is not what the pin names is never moved into place', async () => {
  const journal = install(), pin = pinOf();
  await expect(bringModel(journal, pin, { fetch: serving({ ...FILES, 'model.safetensors': 'other weights' }) }, {})).rejects.toThrow(/model\.safetensors/);
  expect(existsSync(modelDir(journal))).toBe(false);
  expect(modelState(journal, pin, {})).toBe('wanted');
  // More bytes than the pin names are not written out.
  const fresh = install();
  await expect(bringModel(fresh, pin, { fetch: serving({ ...FILES, 'config.json': FILES['config.json'] + ' '.repeat(5000) }) }, {})).rejects.toThrow(/more than/);
  expect(existsSync(modelDir(fresh))).toBe(false);
  // What was fetched whole before the failure is kept, and only the rest is asked for again.
  const rest = serving(FILES);
  expect(await bringModel(journal, pin, { fetch: rest }, {})).toBe('here');
  expect(rest.asked).not.toContain('tokenizer.json');
});

test('a model put beside the journal by hand is marked when it is the pinned one, and left alone when it is another', async () => {
  const journal = install(), pin = pinOf();
  mkdirSync(modelDir(journal), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(modelDir(journal), name), text);
  const before = modelMark(modelDir(journal));
  expect(modelState(journal, pin, {})).toBe('own');
  const none = serving(FILES);
  expect(await bringModel(journal, pin, { fetch: none }, {})).toBe('here');
  expect(none.asked).toEqual([]);
  // The vectors made with it stay its vectors: the mark lies outside the model's directory.
  expect(modelMark(modelDir(journal))).toBe(before);

  const other = install();
  mkdirSync(modelDir(other), { recursive: true });
  writeFileSync(join(modelDir(other), 'config.json'), '{"hidden_size":8}');
  const never = serving(FILES);
  expect(await bringModel(other, pin, { fetch: never }, {})).toBe('own');
  expect(never.asked).toEqual([]);
  expect(readFileSync(join(modelDir(other), 'config.json'), 'utf8')).toBe('{"hidden_size":8}');
});

test('a pin that changed replaces the model that was fetched for the earlier one, and the owner can say to fetch nothing', async () => {
  const journal = install(), first = pinOf();
  await bringModel(journal, first, { fetch: serving(FILES) }, {});
  const NEXT = { ...FILES, 'model.safetensors': 'newer weights '.repeat(100) };
  const second = pinOf(NEXT);
  expect(modelState(journal, second, {})).toBe('wanted');
  expect(await bringModel(journal, second, { fetch: serving(NEXT) }, {})).toBe('here');
  expect(readFileSync(join(modelDir(journal), 'model.safetensors'), 'utf8')).toBe(NEXT['model.safetensors']!);

  const off = install(), asked = serving(FILES);
  expect(modelState(off, first, { TENERAL_EMBED_MODEL: '0' })).toBe('none');
  expect(await bringModel(off, first, { fetch: asked }, { TENERAL_EMBED_MODEL: '0' })).toBe('none');
  expect(asked.asked).toEqual([]);
});
