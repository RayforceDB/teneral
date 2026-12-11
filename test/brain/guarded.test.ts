import { requestFrom } from "../../brain/frame";
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { AGAIN_TIMES, guarded, journalPast, type Serving } from '../../brain/past';
import { RayError } from '../../brain/ray';

// The database is stood in for by the journal read through, behind a server that can be made to
// fail: what is tested is when it is started again, and that it is never given up.

function life() {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-guarded-'));
  const journal = join(dir, 'journal.jsonl');
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'hello' });
  const logs: string[] = [];
  let starts = 0, failing = 0, dead = false;
  const serve = async (): Promise<Serving> => {
    starts += 1;
    if (failing > 0) { failing -= 1; throw new Error('it would not start'); }
    dead = false;
    const read = journalPast(journal);
    // A database that is gone answers every question with an error that says so.
    const served = new Proxy(read, { get: (target, name) => (name === 'by' ? 'store' : typeof (target as never)[name] === 'function' ? (...args: unknown[]) => { if (dead && name !== 'close') throw new RayError('io', 'the connection is closed'); return ((target as never)[name] as (...a: unknown[]) => unknown)(...args); } : (target as never)[name]) });
    return { served, server: { alive: () => !dead, stop: () => {} } as never, build: 'a stand-in' };
  };
  return { journal, logs, serve, starts: () => starts, fail: (times: number) => { failing = times; }, kill: () => { dead = true; }, drop: () => rmSync(dir, { recursive: true, force: true }) };
}
const until = async (holds: () => boolean, turn: () => void): Promise<void> => { for (let i = 0; i < 400 && !holds(); i++) { await Bun.sleep(2); turn(); } };

test('a database that will not start is tried again for as long as the body lives, and never left until the next one', async () => {
  const l = life();
  try {
    l.fail(AGAIN_TIMES + 3);
    const past = guarded(null, l.serve, l.journal, (line) => l.logs.push(line), 1);
    expect(past.by).toBe('journal');
    await until(() => past.by === 'store', () => past.sync());
    expect(past.by).toBe('store');
    expect(l.starts()).toBe(AGAIN_TIMES + 4);
    expect(l.logs.some((line) => line.includes('left until the next start'))).toBe(false);
    past.close();
  } finally { l.drop(); }
});

test('failures are counted in a row: once the database has answered, the next failure is the first again', async () => {
  const l = life();
  try {
    const past = guarded(await l.serve(), l.serve, l.journal, (line) => l.logs.push(line), 1);
    // More failures in one life than the wait grows over, each after the database had answered.
    for (let round = 0; round < AGAIN_TIMES + 2; round++) {
      expect(past.stimuli(['terminal'])).toHaveLength(1);
      l.kill();
      expect(past.stimuli(['terminal'])).toHaveLength(1);
      expect(past.by).toBe('journal');
      const before = Date.now();
      await until(() => past.by === 'store', () => past.sync());
      expect(past.by).toBe('store');
      // The wait is the first one each time (a millisecond here), not one doubled by every failure before.
      expect(Date.now() - before).toBeLessThan(500);
    }
    past.close();
  } finally { l.drop(); }
});

test('a database whose process does not come up in time is given twice as long at every new start', async () => {
  const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const { openServedPast } = await import('../../brain/past');
  const { libraryAt } = await import('../../brain/ray');
  const { serverAt } = await import('../../brain/rayserver');
  const dir = mkdtempSync(join(tmpdir(), 'teneral-guarded-'));
  try {
    const organs = join(dir, 'organs'), journal = join(dir, 'memory', 'journal.jsonl');
    appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'hello' });
    // A library that is there and a program that runs and never listens.
    for (const file of [libraryAt(organs), serverAt(organs)]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, '#!/bin/sh\nexec sleep 30\n'); chmodSync(file, 0o755); }
    const logs: string[] = [];
    const past = await openServedPast(journal, organs, (line) => logs.push(line), { againMs: 1, waitMs: 40 });
    const waited = () => logs.flatMap((line) => /did not accept connections within (\d+) ms/.exec(line)?.[1] ?? []);
    await until(() => waited().length >= 3, () => past.sync());
    expect(waited().slice(0, 3)).toEqual(['40', '80', '160']);
    expect(past.stimuli(['terminal'])).toHaveLength(1);
    past.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The served fixture models the answering branch, not physical database IO.
for (const mode of ['store', 'journal', 'mixed'] as const) {
  test(`request assembly: ${mode} Past answers`, async () => {
    const l = life();
    try {
      const serving = await l.serve();
      if (mode === 'mixed') serving.served = { ...serving.served, places() { throw new Error('one refused question'); } };
      const past = guarded(mode === 'journal' ? null : serving, l.serve, l.journal, () => {}, 1);
      const reads = { store: 0, journal: 0 };
      past.known(); // outside assembly
      requestFrom(past, readEvents(l.journal), 'sys', 5000, undefined, {}, reads);
      past.known();
      expect(reads).toMatchObject(mode === 'mixed' ? { store: 2, journal: 1 } : mode === 'store' ? { store: 3, journal: 0 } : { store: 0, journal: 3 });
    } finally { l.drop(); }
  });
}
