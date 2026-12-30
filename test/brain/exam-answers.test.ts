import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_SYNC } from '../../immune/gates';
import { storeDir } from '../../brain/store';
import { library } from './rayforce';

const EXAM = join(import.meta.dir, '../../brain/exam.ts');

/** What `exam.ts --answer` writes for this journal and these questions, and what it says of where it looked. */
async function answered(events: object[], questions: string[], organs?: string): Promise<{ answers: string[][]; said: string; store: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), 'exam-answers-'));
  const [journal, asked, answers] = [join(dir, 'journal.jsonl'), join(dir, 'asked.jsonl'), join(dir, 'answers.json')];
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  writeFileSync(asked, questions.map((question) => `${JSON.stringify({ question })}\n`).join(''));
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, [NO_SYNC]: '1', ...(organs === undefined ? {} : { TENERAL_ORGANS: organs }) };
  const run = Bun.spawn(['bun', EXAM, '--answer', journal, asked, answers], { env, stdout: 'pipe', stderr: 'pipe' });
  const said = await new Response(run.stderr).text();
  expect(await run.exited).toBe(0);
  return { answers: JSON.parse(readFileSync(answers, 'utf8')) as string[][], said, store: existsSync(storeDir(journal)) };
}

const THINGS = ['the lighthouse lamp', 'a crate of oranges', 'the broken gearbox', 'tickets for the opera', 'the frozen harbour', 'a letter from the notary'];
const at = (i: number): string => new Date(Date.parse('2026-12-01T00:00:00Z') + i * 60_000).toISOString();
const events = THINGS.flatMap((thing, i) => [
  { v: 1, id: `s${i}`, ts: at(3 * i), gen: 'g', type: 'stimulus', source: 'terminal', text: `What do we know of ${thing}?` },
  { v: 1, id: `a${i}`, ts: at(3 * i + 1), gen: 'g', type: 'assistant', text: `We looked into ${thing} and settled it.`, toolCalls: [] },
  { v: 1, id: `k${i}`, ts: at(3 * i + 2), gen: 'g', type: 'note', kind: 'memory.exam.v1', data: { question: `What became of ${thing}?`, events: [`a${i}`] } },
]);
const questions = THINGS.map((thing) => `What became of ${thing}?`);

test('with no database the exam is answered from the journal, and so it is when the one named cannot be used', async () => {
  const plain = await answered(events, questions);
  expect(plain.answers).toHaveLength(THINGS.length);
  for (const [i, found] of plain.answers.entries()) expect(found).toContain(`a${i}`);
  expect(plain.said).toContain('6 questions of the exam answered from the journal');
  const none = await answered(events, questions, join(tmpdir(), 'no-organs-here'));
  expect(none.answers).toEqual(plain.answers);
  expect(none.store).toBe(false);
});

test.skipIf(!library)('with the database it is answered from that, and the answers are the same', async () => {
  const organs = mkdtempSync(join(tmpdir(), 'exam-organs-'));
  mkdirSync(join(organs, 'rayforce'));
  symlinkSync(library!, join(organs, 'rayforce', 'librayforce.so'));
  const stored = await answered(events, questions, organs);
  expect(stored.said).toContain('6 questions of the exam answered from the store');
  expect(stored.answers).toEqual((await answered(events, questions)).answers);
}, 60_000);
