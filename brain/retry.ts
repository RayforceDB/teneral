import { ProviderError } from './provider';

/** Waits after the first, second and third failed turn in a row; after that, the last one each time. */
const DELAYS_MS = [10_000, 60_000, 300_000, 900_000];

/**
 * The longest a provider's Retry-After is taken at its word. A limit may really last a day, and a
 * header may also be wrong, or meant for another client: one of 86400 would park the agent until
 * tomorrow with its owner's line unanswered. Past an hour the request is simply asked again each
 * hour. A request refused for a limit costs nothing, and the hour is four times the longest wait
 * this code chooses by itself, so a provider that asks for patience still gets more than it would.
 */
export const RETRY_AFTER_MAX_MS = 3_600_000;

/**
 * How long to wait before trying again after `failures` failed turns in a row.
 * Short at first, since most failures pass by themselves; long later, so a provider that is down is not hammered.
 * What the provider asked for is waited when it is longer, up to RETRY_AFTER_MAX_MS.
 */
export function retryDelayMs(failures: number, retryAfterMs: number | null = null): number {
  const step = Number.isFinite(failures) ? Math.max(1, Math.floor(failures)) : DELAYS_MS.length;
  const normal = DELAYS_MS[Math.min(step, DELAYS_MS.length) - 1]!;
  return retryAfterMs !== null && Number.isFinite(retryAfterMs) ? Math.max(normal, Math.min(retryAfterMs, RETRY_AFTER_MAX_MS)) : normal;
}

export function describeDelay(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/**
 * How providers say that what was sent is more than the model takes: their codes, and the few
 * phrases they use for it. Not any 400 with "token" or "length" in it: `Unsupported parameter:
 * max_output_tokens` and `string too long, maximum length 64` are refusals of something else, and
 * asked again at half the size they are refused again, with the turn's budget halved for nothing.
 */
const TOO_LONG = /context[_ ]length|context[_ -]?window|maximum context|too many (input |prompt )?tokens|token limit|\binput token length too long\b|(prompt|input|request) is too long|reduce the length of the (messages|input|prompt)/i;

/** The provider's way of saying the request was too long. The loop answers that by asking again with less. */
export function saysTooLong(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  // 413 says it by the status alone: the body of the request was too large, whatever the words.
  return err.status === 413 || (err.status === 400 && TOO_LONG.test(err.body));
}

/**
 * The provider's way of saying it will not take the images in a request: the model has no vision, or the route
 * does not carry them (the ChatGPT plan route answers with its unsupported-capability code). Only asked about a
 * request that held images; the loop then asks again with a note in their place (brain/loop.ts).
 */
export function saysNoImages(err: unknown): boolean {
  return err instanceof ProviderError && (err.status === 400 || err.status === 415 || err.status === 422)
    && /image|vision|multi-?modal|unsupported[ _]content|invalid[ _]content|content[ _]type|subscription_sharing_unsupported_capability/i.test(err.body);
}

/**
 * Why a turn failed, as far as it decides what to do next:
 * - 'own': not the provider at all. This code threw, which no waiting will mend.
 * - 'refused': the provider will not take this request and would not take it again.
 * - 'long': the provider says the request is too long. The loop has by then asked again at half the
 *   budget (brain/loop.ts), so the turn failed at both sizes and would fail again unchanged.
 * - 'passing': the same request may be accepted later, or once the owner mends something outside
 *   (the key, the account): no answer, a timeout, a rate limit, a server fault, a bad key.
 */
export type FailureKind = 'own' | 'refused' | 'long' | 'passing';

/** 4xx statuses that are not about what was sent: the key (401, 403), time (408), the rate (429). */
const NOT_THE_REQUEST = new Set([401, 403, 408, 429]);

/**
 * A 403 that waiting will not mend: the account may not use its ChatGPT plan here, or this route is not open to
 * it. The provider asks that such a request not be repeated. A usage limit (429) is not one of these: it passes.
 */
const NEVER = /subscription_sharing_(user_not_eligible|route_not_supported)|chatpass_v2_/;

export function failureKind(err: unknown): FailureKind {
  if (!(err instanceof ProviderError)) return 'own';
  if (saysTooLong(err)) return 'long';
  const { status } = err;
  if (status === 403 && NEVER.test(err.body)) return 'refused';
  const refused = status !== null && status >= 400 && status < 500 && !NOT_THE_REQUEST.has(status);
  return refused ? 'refused' : 'passing';
}

/** Failures of one kind in a row before waiting stops being the answer. */
export const PATIENCE = 3;

/**
 * What to do after `inARow` failures of `kind` in a row.
 * - 'record': journal a reply saying the provider refused, or that the request stays too long, so the turn is
 *   no longer owed and the owner sees it. Without that the same request would be sent every 15 minutes for ever.
 * - 'exit': leave with a failure, so the stem counts a crash and can roll this generation back.
 */
export function verdict(kind: FailureKind, inARow: number): 'retry' | 'record' | 'exit' {
  if (kind === 'passing' || inARow < PATIENCE) return 'retry';
  return kind === 'own' ? 'exit' : 'record';
}

/**
 * The code of a request the provider's safety filter stopped. Until 24 Dec 2026 it counted as a server's fault: one
 * individual's request was sent again seven times, up to 15 minutes apart, and its owner saw only that it said nothing.
 */
const FILTERED = /"code":\s*"cyber_policy"/;

/** Whether the provider's safety filter stopped the request for what is in it. */
export const saysFiltered = (err: unknown): err is ProviderError => err instanceof ProviderError && FILTERED.test(err.body);

/** Why no answer comes, in a line for the owner's chat. What the provider said is not repeated there: it may quote the conversation. */
export function whySilent(err: unknown): string {
  if (saysFiltered(err)) return 'my provider\'s safety filter refuses our conversation, and leaving out what I had read last did not help. Something in it has to be taken back, or another model chosen (`/model` in the terminal).';
  if (err instanceof ProviderError) return `my provider does not take my requests${err.status ? ` (status ${err.status})` : ''}. The terminal shows what it says.`;
  return 'my turns fail. The terminal shows why.';
}

/** The reply journaled in place of the one the provider would not give. */
export function refusalNote(err: ProviderError, kind: FailureKind): string {
  const said = err.body.trim().slice(0, 500).toWellFormed();
  if (kind === 'long') {
    return `[not from the model] The provider refused the request as too long in ${PATIENCE} turns in a row, with status ${err.status}: ${said}\n` +
      'It was refused even with the conversation cut down to almost nothing: the prompt and the tools alone are too long for this model. The messages before this one could not be answered. ' +
      'Owner, please choose a model with a larger window, or have kits dropped.';
  }
  if (FILTERED.test(err.body)) {
    return `[not from the model] The provider's safety filter stopped the request ${PATIENCE} times in a row: ${said}\n` +
      'The messages before this one could not be answered; they stay in the conversation, and it is tried again when something new arrives. ' +
      'What was read last was left out for a try, and that did not help. Owner, if this goes on: what the filter objects to may be anything in the recent conversation, also what you or I wrote. The provider says above how to ask for access, and `/model` shows and changes the model.';
  }
  return `[not from the model] The provider refused the request ${PATIENCE} times in a row with status ${err.status}: ${said}\n` +
    'The messages before this one could not be answered. Owner, please look: something in the journal or in how the request is built is not accepted.';
}
