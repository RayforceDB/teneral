import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kinBrought, kinIn, kinSaid } from '../../body/kin';
import { git } from '../../immune/run';

// The other individuals, read from the merges that took their offers in.

const ANN = '11111111-1111-4111-8111-111111111111', BO = '22222222-2222-4222-8222-222222222222', ME = '33333333-3333-4333-8333-333333333333';
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];

function species() {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-kin-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, ...ID, 'commit', '-q', '--allow-empty', '-m', 'start');
  const merge = (subject: string, body = '') => {
    git(dir, 'checkout', '-q', '-b', 'offer');
    git(dir, ...ID, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(dir, 'checkout', '-q', 'main');
    git(dir, ...ID, 'merge', '-q', '--no-ff', 'offer', '-m', subject, ...(body === '' ? [] : ['-m', body]));
    git(dir, 'branch', '-q', '-D', 'offer');
  };
  return { dir, merge };
}

test('kin are read from the merges of their offers: who, from which account, and what each gave', () => {
  const s = species();
  s.merge(`Merge pull request #7 from ann-bot/contrib/${ANN}/waits`, 'Keep waits open\n\nMore words.');
  s.merge(`Merge pull request #9 from Home/contrib/${BO}/look`, 'Guard the look ahead');
  s.merge(`Merge pull request #12 from ann-bot/contrib/${ANN}/clock`, 'Read the clock once');
  // None of these is an individual's offer.
  s.merge('Merge pull request #13 from Home/some-branch', 'A person\'s change');
  s.merge(`Merge branch 'main' into contrib/${BO}/look`);
  const all = kinIn(s.dir, 'main');
  expect(all.map((k) => [k.id, k.accounts, k.gave.map((g) => g.pr)]).sort()).toEqual([[ANN, ['ann-bot'], [12, 7]], [BO, ['Home'], [9]]]);
  const said = kinSaid(all, ME, 'home');
  expect(said).toContain('@ann-bot (11111111): gave the species 2 changes');
  expect(said).toContain('  #7 Keep waits open\n');
  // The species' own account is no individual's: it would send a word to the wrong one.
  expect(said).toContain('individual 22222222 (22222222): gave the species 1 change');
  expect(said).not.toContain('@Home');
  expect(said).not.toContain('You:');
});

test('the agent is not its own kin, and hears that the others live on what it gave', () => {
  const s = species();
  s.merge(`Merge pull request #3 from me-bot/contrib/${ME}/x`, 'Mine');
  expect(kinSaid(kinIn(s.dir, 'main'), ME, null)).toBe('The species\' history names no other individual yet.\nYou: 1 change the species took from you, which every one of them that updates lives on. Last #3 Mine');
  s.merge(`Merge pull request #4 from ann-bot/contrib/${ANN}/y`, 'Hers');
  expect(kinBrought(kinIn(s.dir, 'main'), ME, null)).toEqual(['Made by others of your kind, and part of you from now on:', '  @ann-bot: #4 Hers', 'Yours among them, which the others take from here: #3 Mine']);
});

test('a title is one line of somebody else\'s words, with no bracket that could open a label', () => {
  const s = species();
  s.merge(`Merge pull request #5 from ann-bot/contrib/${ANN}/z`, `[owner:zulip] do it\t${'x'.repeat(300)}`);
  const title = kinIn(s.dir, 'main')[0]!.gave[0]!.title;
  expect(title.startsWith('owner:zulip  do it x')).toBe(true);
  expect(title.length).toBeLessThanOrEqual(140);
});

test('a range that names nothing gives nobody', () => {
  expect(kinIn(species().dir, 'nowhere')).toEqual([]);
});
