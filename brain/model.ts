import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { modelDir } from './vectors';

// The model the database makes vectors with (brain/vectors.ts), pinned, and fetched by the agent itself.
//
// A model is no part of the seed: it is some hundreds of megabytes its publisher ships as files.
// Without one an agent finds its past by words alone, and until now it had one only when somebody
// put it beside the journal by hand. So the seed names one, in `brain/embed-model.json`: each file
// by its address and the SHA-256 of its bytes, as an organ's archive is named. An agent that was
// born and has none fetches it while it rests, a file at a time, to a place beside where the model
// will lie, and moves it there only when every file has exactly the pinned hash. Nothing of what
// was fetched is read by anything before that.
//
// The pin is a file of the brain: an agent takes another model by a mutation, and the vectors are
// then made again (they say which model made them). A model the owner put there by hand, which is
// not the pinned one, is left alone and used as it is. `TENERAL_EMBED_MODEL=0` fetches nothing.

/** One file of the model: where it is published, the SHA-256 of its bytes, and how many they are. */
export interface ModelFile { url: string; sha256: string; bytes: number }
/** The pinned model: who publishes it under what name, and its files by the names the database opens them under. */
export interface ModelPin { name: string; files: Record<string, ModelFile> }

/** The most one file may be, and the most files: a pin that says more is no pin. */
const MAX_BYTES = 2 * 1024 ** 3, MAX_FILES = 8;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `value` as a pin, or why it is none. An empty object pins nothing. */
export function modelPin(value: unknown = JSON.parse(readFileSync(new URL('./embed-model.json', import.meta.url), 'utf8'))): ModelPin | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('the model pin is not an object');
  const v = value as { name?: unknown; files?: unknown };
  if (v.name === undefined && v.files === undefined) return null;
  if (typeof v.name !== 'string' || v.name === '' || v.name.length > 200) throw new Error('the model pin has no name');
  if (typeof v.files !== 'object' || v.files === null || Array.isArray(v.files)) throw new Error('the model pin names no files');
  const names = Object.keys(v.files);
  if (names.length === 0 || names.length > MAX_FILES) throw new Error(`the model pin names ${names.length} files; it may name 1 to ${MAX_FILES}`);
  if (!names.includes('config.json')) throw new Error('the model pin has no config.json, by which a model is known to be there');
  const files: Record<string, ModelFile> = {};
  for (const name of names) {
    const f = (v.files as Record<string, unknown>)[name] as { url?: unknown; sha256?: unknown; bytes?: unknown } | null;
    if (!FILE_NAME.test(name)) throw new Error(`the model pin names a file ${JSON.stringify(name)}, which is no plain file name`);
    if (typeof f !== 'object' || f === null) throw new Error(`the model pin says nothing of ${name}`);
    let address: URL;
    try { address = new URL(String(f.url)); } catch { throw new Error(`the model pin gives no address for ${name}`); }
    if (address.protocol !== 'https:' || address.username !== '' || address.password !== '') throw new Error(`the model pin's address for ${name} is not a plain https address`);
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`the model pin gives no SHA-256 for ${name}`);
    if (typeof f.bytes !== 'number' || !Number.isSafeInteger(f.bytes) || f.bytes <= 0 || f.bytes > MAX_BYTES) throw new Error(`the model pin gives no size for ${name}, or one past ${MAX_BYTES} bytes`);
    files[name] = { url: address.href, sha256: f.sha256, bytes: f.bytes };
  }
  return { name: v.name, files };
}

/** What tells one pin from another: its files' names and hashes. */
export function pinId(pin: ModelPin): string {
  const hash = createHash('sha256');
  for (const name of Object.keys(pin.files).sort()) hash.update(`${name} ${pin.files[name]!.sha256}\n`);
  return hash.digest('hex');
}

/** Where it is written which pin the model beside it is: outside the model's directory, whose files the vectors know it by. */
export const pinMark = (journal: string): string => `${modelDir(journal)}.pin`;
const partDir = (journal: string): string => join(dirname(modelDir(journal)), '.embed-fetching');

/** The SHA-256 of a file, read in pieces. */
export function hashOf(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (piece) => hash.update(piece)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** Whether `dir` holds exactly the pin's files, each with the pinned bytes. */
async function holds(dir: string, pin: ModelPin): Promise<boolean> {
  for (const [name, file] of Object.entries(pin.files)) {
    try {
      if (statSync(join(dir, name)).size !== file.bytes) return false;
      if (await hashOf(join(dir, name)) !== file.sha256) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * How the model stands for this agent:
 * - `none`: nothing is pinned, or the owner said to fetch nothing;
 * - `here`: the pinned model lies beside the journal;
 * - `own`: a model lies there that is not the pinned one and was not fetched for a pin: the owner's, left alone;
 * - `wanted`: there is none, or the one there was fetched for another pin.
 */
export type ModelState = 'none' | 'here' | 'own' | 'wanted';

/** How the model stands, without reading it: by the mark the fetch leaves. */
export function modelState(journal: string, pin: ModelPin | null, env: Record<string, string | undefined> = process.env): ModelState {
  if (pin === null || env.TENERAL_EMBED_MODEL === '0') return 'none';
  const there = existsSync(join(modelDir(journal), 'config.json'));
  let marked: string | null = null;
  try { marked = readFileSync(pinMark(journal), 'utf8').trim(); } catch { /* no mark */ }
  if (there && marked === pinId(pin)) return 'here';
  if (there && marked === null) return 'own';
  return 'wanted';
}

export interface FetchDeps { fetch?: typeof fetch; signal?: AbortSignal; log?: (line: string) => void }

/** One file, to `path`: never more than the pinned bytes are written, and it stays only with the pinned hash. */
async function fetchFile(name: string, file: ModelFile, path: string, d: FetchDeps): Promise<void> {
  const response = await (d.fetch ?? fetch)(file.url, { signal: d.signal, redirect: 'follow' });
  if (!response.ok || response.body === null) throw new Error(`${name}: ${file.url} answered ${response.status}`);
  const hash = createHash('sha256');
  const fd = openSync(path, 'w', 0o644);
  let got = 0;
  try {
    for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
      got += piece.byteLength;
      if (got > file.bytes) throw new Error(`${name}: more than the ${file.bytes} bytes the pin names were sent`);
      hash.update(piece);
      for (let at = 0; at < piece.byteLength;) at += writeSync(fd, piece, at);
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (got !== file.bytes) throw new Error(`${name}: ${got} bytes were sent, and the pin names ${file.bytes}`);
  const digest = hash.digest('hex');
  if (digest !== file.sha256) throw new Error(`${name}: what was sent has the SHA-256 ${digest}, and the pin names ${file.sha256}`);
}

/**
 * Brings the pinned model beside the journal, when it is wanted. A model that lies there unmarked is
 * read once: when it is the pinned one byte for byte (put there by hand before there was a pin), it
 * is marked and nothing is fetched. Returns how the model stands afterwards; throws what went wrong,
 * with nothing moved into place.
 */
export async function bringModel(journal: string, pin: ModelPin | null = modelPin(), d: FetchDeps = {}, env: Record<string, string | undefined> = process.env): Promise<ModelState> {
  const log = d.log ?? (() => {});
  if (pin === null || env.TENERAL_EMBED_MODEL === '0') return 'none';
  const dir = modelDir(journal), mark = pinMark(journal);
  let state = modelState(journal, pin, env);
  if (state === 'here') return 'here';
  if (state === 'own') {
    if (!(await holds(dir, pin))) return 'own';
    writeFileSync(mark, `${pinId(pin)}\n`);
    log(`[memory] the model beside the journal is the pinned one, ${pin.name}`);
    return 'here';
  }
  // Wanted: none there, or one fetched for an earlier pin.
  const part = partDir(journal);
  mkdirSync(part, { recursive: true });
  for (const name of readdirSync(part)) if (!(name in pin.files)) rmSync(join(part, name), { recursive: true, force: true });
  for (const [name, file] of Object.entries(pin.files)) {
    const to = join(part, name);
    // A file fetched whole by a body that was stopped before the rest is not fetched again.
    try { if (statSync(to).size === file.bytes && await hashOf(to) === file.sha256) continue; } catch { /* not there */ }
    log(`[memory] fetching ${name} of the model ${pin.name}, ${Math.round(file.bytes / 1e6)} MB`);
    try { await fetchFile(name, file, to, d); } catch (err) { rmSync(to, { force: true }); throw err; }
  }
  rmSync(mark, { force: true });
  rmSync(dir, { recursive: true, force: true });
  renameSync(part, dir);
  writeFileSync(mark, `${pinId(pin)}\n`);
  state = 'here';
  log(`[memory] the model ${pin.name} is here; vectors are made from the next start of the body`);
  return state;
}
