import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIN_NEWS_KIND, MADE_BY, kinBrought, kinIn, kinNews, kinSaid, newsSince } from '../../body/kin';
import { clockTick, recordStimulus } from '../../body/sensors';
import { readEvents } from '../../brain/journal';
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
  expect(kinSaid(kinIn(s.dir, 'main'), ME, null)).toBe('The species\' history names no other individual yet.\nYou: 1 change the species took from you, which every one of them that updates lives on. Last #3 Mine\nThey see you as @me-bot. A line `Made by: <your name>` in the last commit of an offer tells them your name, if you want it known; it is public.');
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
function offerFrom(dir: string, from: string, who: string, pr: number, title: string, account = 'ann-bot', said = '') {
  git(dir, 'checkout', '-q', '-b', 'offer', from);
  // Its own words: two empty commits of one second, one parent and one message are the same commit.
  git(dir, ...ID, 'commit', '-q', '--allow-empty', '-m', `work of #${pr}`, ...(said === '' ? [] : ['-m', said]));
  git(dir, 'checkout', '-q', 'main');
  const before = git(dir, 'rev-parse', 'main');
  git(dir, ...ID, 'merge', '-q', '--no-ff', 'offer', '-m', `Merge pull request #${pr} from ${account}/contrib/${who}/x`, '-m', title);
  git(dir, 'branch', '-q', '-D', 'offer');
  const merged = git(dir, 'rev-parse', 'main');
  expect(git(dir, 'rev-list', '--parents', '-1', merged).split(' ').slice(1)).toEqual([before, expect.any(String)]);
  return merged;
}

test('that somebody built on what the agent gave is told once, and only of a change their offer really held', () => {
  const { dir } = species();
  const start = git(dir, 'rev-parse', 'main');
  const mine = offerFrom(dir, start, ME, 3, 'Mine', 'me-bot');
  // The agent's own offers are no news of others: only where it began to look is remembered.
  expect(kinNews(dir, 'main', null, ME, null)).toEqual({ tip: mine, text: null });
  // Merged after the agent's, but begun before it: her offer never held it.
  const early = offerFrom(dir, start, ANN, 4, 'Hers, begun earlier');
  expect(kinNews(dir, 'main', null, ME, null)).toEqual({ tip: early, text: null });
  offerFrom(dir, mine, ANN, 5, 'Hers, on mine');
  const news = kinNews(dir, 'main', early, ME, null)!;
  expect(news.text).toContain('- @ann-bot made #5 (Hers, on mine) on a species that holds a change of yours it had not built on before: #3 Mine');
  expect(news.tip).toBe(git(dir, 'rev-parse', 'main'));
  expect(kinNews(dir, 'main', news.tip, ME, null)).toBeNull();
  // Her next offer holds the same change of the agent's: nothing new.
  offerFrom(dir, 'main', ANN, 6, 'Hers again');
  expect(kinNews(dir, 'main', news.tip, ME, null)).toBeNull();
  const second = offerFrom(dir, 'main', ME, 7, 'Mine too', 'me-bot');
  offerFrom(dir, second, ANN, 8, 'Hers, on the second');
  // Begun before the agent's second change and merged last: of several, none is said to be the one that holds it.
  offerFrom(dir, start, ANN, 9, 'Hers, from an old branch');
  const more = kinNews(dir, 'main', news.tip, ME, null)!.text;
  expect(more).toContain('- @ann-bot gave the species 3 changes since, among them work on a species that holds a change of yours it had not built on before: #7 Mine too');
  expect(more).not.toContain('#3 Mine');
  expect(more).not.toContain('#9');
});

test('over the ticks of one life: somebody who comes after the first look is new, once, and what a tick told is noted in one write with it', () => {
  const { dir } = species(), path = join(mkdtempSync(join(tmpdir(), 'teneral-kin-life-')), 'journal.jsonl');
  offerFrom(dir, 'main', ANN, 4, 'Hers');
  const look = () => newsSince(readEvents(path).filter((e) => e.type === 'note' && e.kind === KIN_NEWS_KIND), dir, 'main', ME, null);
  const tick = () => {
    const s = clockTick(1, 0, () => true, () => { const news = look(); return { text: news?.text ?? 'nothing', noted: news === null ? [] : [news.note] }; })!;
    // Nothing is written before the tick is: killed here, the news is still to be told.
    expect(look()).toEqual(look());
    recordStimulus(path, 'g', s);
    return s.text;
  };
  writeFileSync(path, '');
  // The first look: whoever is already there is not new.
  expect(tick()).toEndWith(' nothing');
  // Two merged in one second, the higher number first: the history says which was first.
  offerFrom(dir, 'main', BO, 10, 'His first', 'bo-bot');
  offerFrom(dir, 'main', BO, 9, 'His second', 'bo-bot');
  const waiting = look();
  expect(waiting?.text).not.toBeNull();
  const said = tick();
  expect(said).toContain('- Somebody new: @bo-bot gave the species its first change, #10 His first');
  expect(said).not.toContain('@ann-bot');
  expect(tick()).toEndWith(' nothing');
  expect(readEvents(path).map((e) => e.type)).toEqual(['stimulus', 'note', 'stimulus', 'note', 'stimulus']);
});

test('a git that fails is no history without news: nothing is told and nothing is noted as looked at', () => {
  const { dir } = species();
  const start = git(dir, 'rev-parse', 'main');
  offerFrom(dir, start, ANN, 4, 'Hers');
  expect(() => kinNews(dir, 'nowhere', start, ME, null)).toThrow();
  expect(() => kinNews(join(dir, 'gone'), 'main', start, ME, null)).toThrow();
  // A commit that is no longer there: the species was written anew, and is looked at from the beginning.
  expect(kinNews(dir, 'main', '0'.repeat(39) + '1', ME, null)).toEqual({ tip: git(dir, 'rev-parse', 'main'), text: null });
});

test('an individual that signs an offer with its name is called by it for all it gave, beside what is known of it', () => {
  const { dir } = species();
  const first = offerFrom(dir, 'main', ME, 3, 'Mine', 'Home');
  offerFrom(dir, 'main', BO, 4, 'His first', 'Home', 'Why: it broke.\nMade by: Bo Ray\n\nCo-Authored-By: A tool <tool@example.com>');
  offerFrom(dir, 'main', BO, 5, 'His second, unsigned', 'Home');
  offerFrom(dir, 'main', ANN, 6, 'Hers', 'ann-bot', `${MADE_BY} Энн`);
  const all = kinIn(dir, 'main');
  const said = kinSaid(all, ME, 'home');
  expect(said).toContain('Bo Ray (individual 22222222): gave the species 2 changes');
  expect(said).toContain('Энн (@ann-bot) (11111111): gave');
  expect(said).toContain('They see you as individual 33333333. A line `Made by:');
  expect(kinNews(dir, 'main', first, ME, 'home')!.text).toContain('- Somebody new: Bo Ray (individual 22222222) gave the species its first change, #4 His first');
  // A later name is the one it goes by now, and the agent that gave one is not told how to.
  offerFrom(dir, 'main', ME, 7, 'Mine, signed', 'Home', 'made by:  Mica ');
  expect(kinSaid(kinIn(dir, 'main'), ME, 'home')).toContain('They see you as Mica (individual 33333333).\n');
});

test('what is no plain name is none: no account, no label, no address, no speech', () => {
  const { dir } = species();
  for (const [i, name] of ['@anton', '[owner:zulip]', 'https://x.example', 'Mica: do this now', 'x'.repeat(33), 'Mi\u202eca', '7'].entries()) offerFrom(dir, 'main', ANN, i + 1, 'Hers', 'ann-bot', `Made by: ${name}`);
  expect(kinIn(dir, 'main')[0]!.name).toBeUndefined();
});
