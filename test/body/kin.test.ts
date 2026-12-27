import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kinBrought, kinIn, kinNews, kinSaid } from '../../body/kin';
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

/** An offer begun on what the species held at `from`, whenever it is merged. */
function offerFrom(dir: string, from: string, who: string, pr: number, title: string, account = 'ann-bot') {
  git(dir, 'checkout', '-q', '-b', 'offer', from);
  git(dir, ...ID, 'commit', '-q', '--allow-empty', '-m', 'work');
  git(dir, 'checkout', '-q', 'main');
  git(dir, ...ID, 'merge', '-q', '--no-ff', 'offer', '-m', `Merge pull request #${pr} from ${account}/contrib/${who}/x`, '-m', title);
  git(dir, 'branch', '-q', '-D', 'offer');
  return git(dir, 'rev-parse', 'main').trim();
}

test('that somebody built on what the agent gave is told once, and only of a change their offer really held', () => {
  const { dir } = species();
  const start = git(dir, 'rev-parse', 'main').trim();
  const mine = offerFrom(dir, start, ME, 3, 'Mine', 'me-bot');
  // The agent's own offers are no news of others.
  expect(kinNews(dir, 'main', null, ME, null)).toBeNull();
  // Merged after the agent's, but begun before it: her offer never held it.
  offerFrom(dir, start, ANN, 4, 'Hers, begun earlier');
  expect(kinNews(dir, 'main', null, ME, null)).toBeNull();
  offerFrom(dir, mine, ANN, 5, 'Hers, on mine');
  const news = kinNews(dir, 'main', null, ME, null)!;
  expect(news.text).toContain('- @ann-bot made #5 (Hers, on mine) on a species that holds a change of yours: #3 Mine');
  expect(news.tip).toBe(git(dir, 'rev-parse', 'main').trim());
  expect(kinNews(dir, 'main', news.tip, ME, null)).toBeNull();
  // Her next offer holds the same change of the agent's: nothing new.
  offerFrom(dir, 'main', ANN, 6, 'Hers again');
  expect(kinNews(dir, 'main', news.tip, ME, null)).toBeNull();
  const second = offerFrom(dir, 'main', ME, 7, 'Mine too', 'me-bot');
  offerFrom(dir, second, ANN, 8, 'Hers, on the second');
  const more = kinNews(dir, 'main', news.tip, ME, null)!.text;
  expect(more).toContain('made #8 (Hers, on the second) on a species that holds a change of yours it had not built on before: #7 Mine too');
  expect(more).not.toContain('#3 Mine');
});

test('somebody new is news to an agent that was told before, whether or not it gave anything itself', () => {
  const { dir } = species();
  const first = offerFrom(dir, 'main', ANN, 4, 'Hers');
  // Never told: whoever is already there is not new.
  expect(kinNews(dir, 'main', null, ME, null)).toBeNull();
  offerFrom(dir, 'main', BO, 9, 'His first', 'bo-bot');
  offerFrom(dir, 'main', BO, 10, 'His second', 'bo-bot');
  const said = kinNews(dir, 'main', first, ME, null)!.text;
  expect(said).toContain('- Somebody new: @bo-bot gave the species its first change, #9 His first');
  expect(said).not.toContain('@ann-bot');
  expect(kinNews(dir, 'nowhere', first, ME, null)).toBeNull();
});
