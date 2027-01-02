import { expect, test } from 'bun:test';
import { ProviderError, retryAfterMs } from '../../brain/provider';
import { RETRY_AFTER_MAX_MS, describeDelay, failureKind, refusalNote, retryDelayMs, saysNoImages, saysTooLong, verdict } from '../../brain/retry';

test('the wait after a failed turn grows: 10 s, 1 min, 5 min, then every 15 min', () => {
  expect([1, 2, 3, 4, 5, 100].map(retryDelayMs)).toEqual([10_000, 60_000, 300_000, 900_000, 900_000, 900_000]);
});

test('a count that makes no sense still gives a wait, never zero', () => {
  for (const failures of [0, -1, NaN, 1.5, Infinity]) expect(retryDelayMs(failures)).toBeGreaterThanOrEqual(10_000);
});

test('a provider Retry-After extends the ordinary wait but never shortens it', () => {
  expect(retryDelayMs(1, 120_000)).toBe(120_000);
  expect(retryDelayMs(3, 1_000)).toBe(300_000);
  expect(retryDelayMs(1, null)).toBe(10_000);
});

test('Retry-After accepts delta seconds and HTTP dates and rejects malformed or past values safely', () => {
  const now = Date.parse('2026-11-15T00:00:00Z');
  const response = (value: string | null) => new Response('', { headers: value === null ? {} : { 'retry-after': value } });
  expect(retryAfterMs(response('12'), now)).toBe(12_000);
  expect(retryAfterMs(response('0.5'), now)).toBe(500);
  expect(retryAfterMs(response('Wed, 15 Nov 2026 00:01:00 GMT'), now)).toBe(60_000);
  expect(retryAfterMs(response('Wed, 15 Nov 2026 00:00:00 GMT'), now)).toBe(0);
  for (const value of [null, '', '-1', 'soon', '12 seconds', '1e3']) expect(retryAfterMs(response(value), now)).toBeNull();
});

test('delays are said the way a person reads them', () => {
  expect([10_000, 60_000, 300_000, 900_000].map(describeDelay)).toEqual(['10 s', '1 min', '5 min', '15 min']);
});

const refused = (status: number | null, body = 'nope') => new ProviderError(`provider answered ${status}: ${body}`, status, body);

test('a refusal for length is told by status and words, and only from the provider', () => {
  expect(saysTooLong(refused(400, 'maximum context length is 8192 tokens'))).toBe(true);
  expect(saysTooLong(refused(413, 'Request too LONG: reduce the Length'))).toBe(true);
  expect(saysTooLong(refused(400, 'unknown model'))).toBe(false);
  expect(saysTooLong(refused(429, 'token rate limit'))).toBe(false);
  expect(saysTooLong(refused(null, 'context'))).toBe(false);
  expect(saysTooLong(new Error('provider answered 400: context length'))).toBe(false);
});

test('a failure is the body\'s own, a refusal of this request, or something that may pass', () => {
  for (const err of [new TypeError('x is not a function'), new Error('provider answered 400: text only'), 'a string', undefined]) {
    expect(failureKind(err)).toBe('own');
  }
  for (const status of [400, 404, 405, 409, 415, 422, 499]) expect(failureKind(refused(status))).toBe('refused');
  // A bad key, a timeout, a rate limit, a server fault, no answer at all: the same request may be accepted later.
  for (const status of [401, 403, 408, 429, 500, 502, 503, 529, 200, null]) expect(failureKind(refused(status))).toBe('passing');
  // Too long is a kind of its own: the loop has already tried it ever smaller before the turn failed.
  expect(failureKind(refused(400, 'maximum context length exceeded'))).toBe('long');
  expect(failureKind(refused(413, 'too many tokens'))).toBe('long');
});

test('three of a kind in a row: a refusal is put on the record, the body\'s own fault goes to the stem, the rest is retried', () => {
  expect([1, 2, 3, 4].map((n) => verdict('refused', n))).toEqual(['retry', 'retry', 'record', 'record']);
  expect([1, 2, 3, 4].map((n) => verdict('own', n))).toEqual(['retry', 'retry', 'exit', 'exit']);
  expect([1, 2, 3, 50].map((n) => verdict('passing', n))).toEqual(['retry', 'retry', 'retry', 'retry']);
});

test('a request that stays too long is put on the record after three turns as well, not sent every 15 minutes for ever', () => {
  expect([1, 2, 3, 4].map((n) => verdict('long', n))).toEqual(['retry', 'retry', 'record', 'record']);
});

test('the note for a request that stays too long says that leaving out the conversation did not help, and what would', () => {
  const err = refused(400, `maximum context length is 8192 tokens ${'x'.repeat(2000)}`);
  const note = refusalNote(err, failureKind(err));
  expect(note.startsWith('[not from the model]')).toBe(true);
  expect(note).toContain('400');
  expect(note).toContain('maximum context length is 8192 tokens');
  expect(note).toMatch(/even with the conversation cut down to almost nothing/);
  expect(note).toContain('a model with a larger window');
  expect(note).toMatch(/could not be answered/);
  expect(note).toMatch(/owner/i);
  expect(note.length).toBeLessThan(1000);
  expect(note.isWellFormed()).toBe(true);
  // The other refusals keep their own words.
  expect(refusalNote(refused(422, 'bad'), 'refused')).not.toContain('larger window');
});

test('the note for a refusal names the status, the start of what the provider said, and the owner', () => {
  const note = refusalNote(refused(422, `tool_calls.0.function.name: invalid ${'x'.repeat(2000)}`), 'refused');
  expect(note).toContain('422');
  expect(note).toContain('tool_calls.0.function.name: invalid');
  expect(note).toMatch(/could not be answered/);
  expect(note).toMatch(/owner/i);
  expect(note.length).toBeLessThan(900);
  expect(note.isWellFormed()).toBe(true);
});

test('a refusal of the images in a request is told from other refusals', () => {
  const refusals = [
    new ProviderError('x', 400, '{"error":{"message":"Invalid content type. image_url is only supported by certain models.","type":"invalid_request_error"}}'),
    new ProviderError('x', 400, 'this model does not support vision'),
    new ProviderError('x', 400, '{"error":{"message":"Unsupported content: input_image"}}'),
    new ProviderError('x', 422, 'messages.1.content: multimodal input is not enabled'),
    new ProviderError('x', 415, 'unsupported image format'),
    // The plan route's code for an input it does not carry, before the stream (400) or in it (mapped to 400).
    new ProviderError('x', 400, '{"error":{"code":"subscription_sharing_unsupported_capability","message":null}}'),
  ];
  for (const err of refusals) expect(saysNoImages(err)).toBe(true);
  const others = [
    new ProviderError('x', 400, 'unknown model'),
    new ProviderError('x', 400, 'This model\'s maximum context length is 8192 tokens'),
    new ProviderError('x', 429, 'image rate limit'),
    new ProviderError('x', 500, 'image decoder crashed'),
    new ProviderError('x', null, 'image'),
    new Error('400 image not supported'),
  ];
  for (const err of others) expect(saysNoImages(err)).toBe(false);
});

test('a call its caller cancelled is not read as too long or as a refusal of images, and never as this code\'s own fault', () => {
  const cancelled = new ProviderError('provider request cancelled', null);
  expect(saysTooLong(cancelled)).toBe(false);
  expect(saysNoImages(cancelled)).toBe(false);
  // Should one ever reach the patience loop, it is not counted towards an exit: the loop itself ends an interrupted turn before that (brain/loop.ts).
  expect(failureKind(cancelled)).toBe('passing');
  expect(verdict(failureKind(cancelled), 100)).toBe('retry');
});

test('what the provider asks to be waited is waited, up to an hour', () => {
  expect(retryDelayMs(1, 30 * 60_000)).toBe(30 * 60_000);
  // A day in a header would park the agent until tomorrow with its owner's line unanswered.
  expect(retryDelayMs(1, 86_400_000)).toBe(RETRY_AFTER_MAX_MS);
  expect(retryDelayMs(4, 86_400_000)).toBe(RETRY_AFTER_MAX_MS);
  expect(RETRY_AFTER_MAX_MS).toBe(3_600_000);
});

test('too long is said by the provider\'s codes and phrases, not by any refusal that mentions tokens or a length', () => {
  const refused = (status: number, body: string) => new ProviderError('x', status, body);
  for (const body of [
    '{"error":{"code":"context_length_exceeded","message":"Your input exceeds the context window of this model."}}',
    'This model\'s maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.',
    'prompt is too long: 210000 tokens > 200000 maximum',
    'Please reduce the length of the messages.',
    'exceeded model token limit',
  ]) expect(saysTooLong(refused(400, body))).toBe(true);
  for (const body of [
    '{"error":{"message":"Unsupported parameter: \'max_output_tokens\' is not supported with this model."}}',
    '{"error":{"message":"Invalid \'tools[3].name\': string too long. Expected a string with maximum length 64","code":"string_above_max_length"}}',
    '{"error":{"message":"max_tokens is too large: 99999. This model supports at most 4096 completion tokens"}}',
    'invalid token in request body',
  ]) expect(saysTooLong(refused(400, body))).toBe(false);
  // 413 is the size of what was sent, whatever the words.
  expect(saysTooLong(refused(413, ''))).toBe(true);
});

test('Kimi input token length means context overflow, not a missing tool result or an output limit', () => {
  const message = 'Input token length too long';
  expect(failureKind(refused(400, message))).toBe('long');
  expect(failureKind(refused(400, JSON.stringify({ error: { message } })))).toBe('long');
  expect(failureKind(refused(400, 'tool_call_id is not found'))).toBe('refused');
  expect(failureKind(refused(400, 'Output token length too long'))).toBe('refused');
  expect(failureKind(refused(429, message))).toBe('passing');
});
