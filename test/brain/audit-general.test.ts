import { expect, test } from 'bun:test';
import { overOf } from '../../brain/trouble';
import { showsImages } from '../../brain/wire';

// What used to name one service and holds for any.

test('the owner\'s images are taken from whichever chat the owner speaks in, and from nobody else', () => {
  expect(['terminal', 'owner:zulip', 'owner:rayboard', 'owner:anything'].map(showsImages)).toEqual([true, true, true, true]);
  expect(['agent:zulip', 'zulip', 'clock', undefined, 7].map(showsImages)).toEqual([false, false, false, false, false]);
});

test('a service that is reached again ends the trouble that it could not be, under whatever name it is told', () => {
  expect(overOf('[telegram] connected again after 3 min')).toEqual([{ where: 'telegram', was: 'the service could not be reached' }]);
  expect(overOf('[zulip] connected again after 3 min')).toEqual([{ where: 'zulip', was: 'the service could not be reached' }]);
  expect(overOf('[tool] connected again')).toEqual([]);
  expect(overOf('[zulip] not connected again yet')).toEqual([]);
});
