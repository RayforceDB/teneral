import { cacheProbe, type CacheProbe } from "../body/cache-probe";
import { beat, follower, rest, type Pulse } from './pulse';
import type { ToolCall, Usage } from './journal';
import { CHATGPT_USAGE_URL, providerFor, userAgent } from './providers';
import { accessToken, apiBase } from './signin';
import type { Image } from '../body/images';
import { clip } from '../body/text';
import { CUT_MARK } from './quiet';
import { NEXT_STIMULUS } from './wire';

import { knownFirst } from './steady';

export { CUT_MARK, cutReason, stoppedAtLimit } from './quiet';
export { knownFirst };

export interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  /**
   * Images that go with this message: on a user message what the owner sent, on a tool message
   * what `look` returned (brain/memory.ts puts them nowhere else). Not a wire field: each protocol
   * turns it into its own image parts, below.
   */
  images?: Image[];
  /**
   * What the message is, where brain/memory.ts says so: a memory told before the conversation, or
   * what the agent knows and means to do. Not a wire field: it says where a protocol may put it.
   */
  place?: 'memory' | 'known' | 'change';
  /** Of what is known: the text it was first sent with in the request held now, for the wires that show it before the conversation (brain/steady.ts). */
  held?: string;
}

export interface ToolSpec {
  strict?: boolean;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Reply {
  text: string;
  toolCalls: ToolCall[];
  /** What the provider says the request cost, when it says. */
  usage?: Usage;
  /** A summary of the model's reasoning, when the provider gives one. For the owner's terminal: it is journaled and never sent back. */
  reasoning?: string;
  /** The output budget stopped this reply. It needs a continuation, not tools from a partial call. */
  cutOff?: boolean;
  /** A provider-delivered call retained for the continuation, never executed before it is whole. */
  partialCalls?: ToolCall[];
}

/** The longest reasoning summary that is journaled. */
const REASONING_CAP = 4000;

/** A reasoning summary as it may be journaled and shown on a terminal: well-formed, no control characters but newline and tab, clipped. */
export function tidyReasoning(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.toWellFormed().replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
  return clean === '' ? undefined : clip(clean, REASONING_CAP);
}

/** Token counts from a provider's `usage`, under whichever names it uses; undefined unless both are numbers. */
function readUsage(raw: unknown): Usage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const input = count(u.prompt_tokens ?? u.input_tokens);
  const output = count(u.completion_tokens ?? u.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const details = (u.prompt_tokens_details ?? u.input_tokens_details) as { cached_tokens?: unknown; image_tokens?: unknown } | null | undefined;
  const cached = count(details?.cached_tokens);
  const images = count(details?.image_tokens);
  return { input, output, ...(cached === undefined ? {} : { cached }), ...(images === undefined ? {} : { images }) };
}

/** A reply without the keys it has nothing for. */
function withExtras(reply: Reply, usage: Usage | undefined, reasoning: string | undefined): Reply {
  if (usage !== undefined) reply.usage = usage;
  if (reasoning !== undefined) reply.reasoning = reasoning;
  return reply;
}

const dataUrl = (image: Image): string => `data:${image.mime};base64,${image.data}`;
const names = (images: Image[]): string => images.map((image) => image.name).join(', ');

/** Adjacent stimuli remain distinguishable, but endpoints see one user turn rather than a role sequence some reject. */
function joinedStimuli(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const previous = out.at(-1);
    if (previous?.role !== 'user' || message.role !== 'user') { out.push(message); continue; }
    const text = [previous.content, message.content].filter((part): part is string => typeof part === 'string' && part !== '').join(`\n\n${NEXT_STIMULUS}\n\n`);
    out[out.length - 1] = { ...previous, content: text || null, images: [...(previous.images ?? []), ...(message.images ?? [])] };
  }
  return out;
}

/**
 * The list as chat-completions takes it. A user message with images becomes text and `image_url`
 * parts. A tool message may hold only text there, so what `look` returned follows as a user
 * message of its own, after the last result of that reply: results must not be parted from their calls.
 */
export function toChatMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let held: Image[] = [];
  const part = (image: Image) => ({ type: 'image_url', image_url: { url: dataUrl(image) } });
  const flush = (): void => {
    if (held.length > 0) out.push({ role: 'user', content: [{ type: 'text', text: `[the result of look, as an image: ${names(held)}]` }, ...held.map(part)] });
    held = [];
  };
  for (const m of joinedStimuli(messages)) {
    if (m.role !== 'tool') flush();
    const { images, place: _place, held: _held, ...rest } = m;
    if (!images || images.length === 0) out.push(rest);
    else if (m.role === 'tool') {
      out.push(rest);
      held.push(...images);
    } else out.push({ ...rest, content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...images.map(part)] });
  }
  flush();
  return out;
}

export interface RequestTiming { durationMs: number; firstByteMs: number | null }
export interface ProviderCallOptions {
  signal?: AbortSignal;
  maxOutputTokens?: number;
  /** Local measurement identity only. Omitted for the main conversation. */
  cacheProbeScope?: object;
  onCacheProbe?: (data: CacheProbe) => void;
  /**
   * Asked before this request says anything in the pulse file, and before it clears it. A request
   * that goes on beside a turn answers false while the turn runs: the pulse is the turn's to write.
   */
  mayPulse?: () => boolean;
  onTiming?: (timing: RequestTiming) => void;
  /**
   * The request is the agent's own conversation, which its next turn goes on from: where the wire
   * caches for minutes only (Messages), the provider keeps that cache warm for a while after the
   * reply, and says what each keeping cost here. Requests beside it (a glance, a settle) leave it be.
   */
  keepWarm?: (usage: Usage) => void;
  /**
   * When the agent is next woken by itself, as far as is known: the cache is kept warm until then when that is near
   * enough for keeping to cost less than writing the cache again, and otherwise for the usual while.
   */
  nextWake?: () => number | undefined;
  /** Internal Responses-stream hook installed by timedProvider; called for the first body chunk. */
  onFirstByte?: () => void;
  /** A completed output-text fragment from a Responses stream. */
  onTextDelta?: (delta: string) => void;
}
/** Time a provider call across protocol retries. Telemetry failures never replace the model's reply or error. */
function timedProvider(provider: Provider): Provider {
  return async (messages, tools, options) => {
    if (options?.onTiming === undefined) return provider(messages, tools, options);
    const started = performance.now();
    let firstByteMs: number | null = null;
    let reported = false;
    const finish = (): void => {
      if (reported) return;
      reported = true;
      try { options.onTiming?.({ durationMs: Math.round(performance.now() - started), firstByteMs }); } catch { /* telemetry only */ }
    };
    const instrumented: ProviderCallOptions = { ...options, onFirstByte: () => { if (firstByteMs === null) firstByteMs = Math.round(performance.now() - started); } };
    try { return await provider(messages, tools, instrumented); } finally { finish(); }
  };
}
function outputLimit(options?: ProviderCallOptions): number | undefined {
  const value = options?.maxOutputTokens;
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 32768))
    throw new Error("maxOutputTokens must be an integer from 1 to 32768");
  return value;
}
export type Provider = (messages: ChatMessage[], tools: ToolSpec[], options?: ProviderCallOptions) => Promise<Reply>;

export interface ProviderConfig {
  /** Anthropic's compatibility API documents the older Chat Completions output bound. */
  limitField?: 'max_tokens' | 'max_completion_tokens';
  baseUrl: string;
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  /** How long one request may take, headers and body together. Default: ten minutes. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 600_000;
/** How long a streamed request may take in all, however steadily it arrives. Six times the silence it is allowed. */
const DEFAULT_TOTAL_MS = 3_600_000;

/**
 * A request that failed on the provider's side or on the way there. Anything else thrown during a
 * turn is this code's own fault, and the two are handled differently (see brain/retry.ts).
 */
export class ProviderError extends Error {
  /** The HTTP status, or null when no answer came: not reachable, or timed out. */
  readonly status: number | null;
  /** What the provider said, as far as it was read. */
  readonly body: string;
  /** Retry-After, when the provider supplied one; milliseconds from the error's creation. */
  readonly retryAfterMs: number | null;

  constructor(message: string, status: number | null, body = '', retryAfterMs: number | null = null) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

export function retryAfterMs(res: Response, now = Date.now()): number | null {
  const value = res.headers.get('retry-after')?.trim();
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && /^\d+(?:\.\d+)?$/.test(value)) return Math.max(0, seconds * 1000);
  // Date.parse accepts implementation-specific strings; HTTP dates are the only date form here.
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** What a call is rejected with when its caller cancelled it (`options.signal`). Not a failure of the provider: nothing is to be tried again. */
const cancelled = (): ProviderError => new ProviderError('provider request cancelled', null);

/** Some endpoints answer with a list of parts instead of a string; the text parts are the reply. */
type WireContent = string | null | unknown[];

function contentText(content: WireContent | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'object' && part !== null ? (part as { text?: unknown }).text : undefined))
    .filter((text): text is string => typeof text === 'string')
    .join('');
}

function parseArgs(raw: unknown): unknown {
  // Some endpoints send the arguments already parsed, and some leave them out for a tool that takes none.
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * The model's tool calls, whatever shape they came in. Nothing here throws: a call that cannot be
 * read is kept as a call to `unknown` carrying what was sent, so the loop answers it with an error
 * and the model sees its mistake.
 */
function readCalls(raw: unknown): ToolCall[] {
  if (raw === undefined || raw === null) return [];
  const taken = new Set<string>();
  return (Array.isArray(raw) ? raw : [raw]).map((entry: unknown, i) => {
    const c = (typeof entry === 'object' && entry !== null ? entry : {}) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } | null };
    // Results are paired with calls by id, so each call in a reply needs one of its own.
    let id = typeof c.id === 'string' && c.id !== '' ? c.id : `call_${i}`;
    while (taken.has(id)) id = `${id}_${i}`;
    taken.add(id);
    const fn = c.function;
    if (typeof fn !== 'object' || fn === null || typeof fn.name !== 'string') return { id, name: 'unknown', args: entry };
    return { id, name: fn.name, args: parseArgs(fn.arguments) };
  });
}

export function openAiProvider(cfg: ProviderConfig): Provider {
  const send = cfg.fetch ?? fetch;
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (messages, tools, options) => {
    // Cancelled before it began: nothing is sent.
    if (options?.signal?.aborted) throw cancelled();
    const limit = outputLimit(options);
    const body: Record<string, unknown> = { model: cfg.model, messages: toChatMessages(knownFirst(messages)) };
    if (limit !== undefined) body[cfg.limitField ?? 'max_completion_tokens'] = limit;
    if (tools.length > 0) body.tools = tools.map((t) => ({ type: 'function', function: t }));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let res: Response;
    let text: string;
    try {
      res = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      text = await res.text();
    } catch (err) {
      if (options?.signal?.aborted) throw cancelled();
      // Without a limit, an endpoint that stops answering would hold the agent forever.
      if (signal.aborted) throw new ProviderError(`provider timed out after ${timeoutMs / 1000}s`, null);
      throw new ProviderError(`provider could not be reached: ${err instanceof Error ? err.message : String(err)}`, null);
    }
    if (!res.ok) throw new ProviderError(`provider answered ${res.status}: ${text.slice(0, 2000)}`, res.status, text, retryAfterMs(res));
    let parsed: { choices?: { finish_reason?: unknown; message?: { content?: WireContent; tool_calls?: unknown; reasoning_content?: unknown; reasoning?: unknown; refusal?: unknown } }[]; usage?: unknown } | null;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderError(`provider reply is not JSON: ${text.slice(0, 2000)}`, res.status, text);
    }
    const choice = parsed?.choices?.[0];
    const message = choice?.message;
    if (!message) throw new ProviderError(`provider reply has no message: ${text.slice(0, 2000)}`, res.status, text);
    // Endpoints that show a model's reasoning do it under one of two names; neither is in the protocol itself.
    const reasoning = tidyReasoning(message.reasoning_content) ?? tidyReasoning(message.reasoning);
    const cutOff = choice?.finish_reason === 'length';
    // A filter that stopped the reply is said as the Responses route says it: marked, and not continued.
    const stopped = cutOff ? 'length' : choice?.finish_reason === 'content_filter' ? 'content_filter' : null;
    // A refusal comes in a field of its own, with no content beside it: it is what the model said.
    const content = contentText(message.content) || (typeof message.refusal === 'string' ? message.refusal : '');
    return withExtras({
      text: stopped !== null ? `${content}${content === '' ? '' : '\n'}${CUT_MARK} ${stopped}]` : content,
      toolCalls: cutOff ? [] : readCalls(message.tool_calls), ...(cutOff ? { cutOff, partialCalls: readCalls(message.tool_calls) } : {}),
    }, readUsage(parsed?.usage), reasoning);
  };
}

// --- The Responses API, streamed and stateless ---
//
// The second wire protocol. The loop still hands over the chat-shaped list buildMessages makes;
// here it becomes Responses input, and the reply is put together from the event stream. Nothing
// is stored on the provider's side (`store: false`), so every request carries the whole history.
// Reasoning items the model returns are not kept or sent back: the journal has no field for them.
// Only the summary of the reasoning is asked for and read, for the owner to see.

export interface ResponsesConfig {
  /** ChatGPT session affinity, our own identity; absent on API-key routes. */
  sessionId?: string;
  /** Stable per-individual routing hint. */
  cacheKey?: string;
  /** Where requests go; asked before each one. */
  baseUrl: () => string;
  /** The bearer token. Asked for before each request, and once more, naming the token refused, after a 401. */
  token: (rejected?: string) => Promise<string>;
  model: string;
  /** Set where the provider wants function tools grouped in a namespace (brain/providers.ts). */
  namespace?: string;
  /** Set where the system prompt goes as the first message (brain/providers.ts). */
  promptFirst?: boolean;
  /** False where a summary of the reasoning must not be asked for. Default: asked for, and no longer once the provider refuses the field. */
  summaries?: boolean;
  fetch?: typeof fetch;
  /**
   * How long nothing may arrive: before the first byte, and between one piece of the stream and the
   * next. Default: ten minutes. An answer that keeps arriving is not cut for being long: a model that
   * reasons for a quarter of an hour and says so as it goes is at work, and asked again it would only begin again.
   */
  timeoutMs?: number;
  /** How long one request may take in all. Default: an hour. */
  totalMs?: number;
  /** Told where each request stands as its answer arrives (brain/pulse.ts). Default: the pulse file the stem named. */
  pulse?: (pulse: Omit<Pulse, 'at'> | null) => void;
}

type Item = Record<string, unknown>;

/**
 * The system text is given apart: the ChatGPT plan route rejects system messages among the input. `responsesProvider`
 * sends it as `instructions`, or as a `developer` message before the input (`promptFirst` in brain/providers.ts). A call is a `function_call` item and its result a `function_call_output`, paired by
 * `call_id`. No item has an `id`: ids name items stored at the provider, and nothing is stored.
 * Images are `input_image` parts: beside the text in a user message, and in the output of a call,
 * which on this protocol may be a list of parts instead of a string.
 */
export function toResponsesInput(messages: ChatMessage[], namespace?: string): { instructions: string; input: Item[] } {
  const system: string[] = [];
  const input: Item[] = [];
  const part = (image: Image): Item => ({ type: 'input_image', image_url: dataUrl(image) });
  for (const m of joinedStimuli(messages)) {
    if (m.role === 'system') {
      if (m.content) system.push(m.content);
    } else if (m.role === 'tool') {
      const text = m.content ?? '';
      input.push({ type: 'function_call_output', call_id: m.tool_call_id ?? '', output: m.images?.length ? [...(text ? [{ type: 'input_text', text }] : []), ...m.images.map(part)] : text });
    } else {
      if (m.images?.length) input.push({ role: m.role, content: [...(m.content ? [{ type: 'input_text', text: m.content }] : []), ...m.images.map(part)] });
      else if (m.content) input.push({ role: m.role, content: m.content });
      for (const c of m.tool_calls ?? []) {
        input.push({ type: 'function_call', call_id: c.id, name: c.function.name, arguments: c.function.arguments, ...(namespace ? { namespace } : {}) });
      }
    }
  }
  return { instructions: system.join('\n\n'), input };
}

/**
 * The tools as the Responses API takes them. Not strict unless a tool asks to be: strict, every field is required, so a
 * field that is to be left out is filled all the same, and an optional choice from a list is always one of its values.
 * On 11 Dec 2026 Morsel, on that route, asked `events` with `count` every time, for it could not leave it out, got a number
 * where it wanted the events, and asked the same seven times running; before that `work` and `lesson` had each been
 * made not strict by hand, after hundreds of refused calls (Kocia, 4 Dec: 222 of 230 failed calls).
 */
export function toResponsesTools(tools: ToolSpec[], namespace?: string): Item[] {
  const flat = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: t.strict ?? false }));
  if (!namespace || flat.length === 0) return flat;
  return [{ type: 'namespace', name: namespace, description: 'The tools of the teneral agent.', tools: flat }];
}

/** The HTTP status that goes with an error code that arrived inside a stream. From the provider's documentation; anything else counts as its fault (500). */
const CODE_STATUS: Record<string, number> = {
  subscription_sharing_usage_limit_exceeded: 429,
  rate_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_route_not_supported: 403,
  subscription_sharing_invalid_user: 401,
  subscription_sharing_unsupported_capability: 400,
  context_length_exceeded: 400,
  // What the provider's safety filter would not take: about the request, not a fault of the server that a wait mends.
  cyber_policy: 400,
  invalid_prompt: 400,
};

/** Where the owner looks when their ChatGPT plan's limit, or this app's share of it, is used up. */
function hint(body: string): string {
  return body.includes('subscription_sharing_usage_limit_exceeded') ? ` The ChatGPT plan's usage limit is reached; manage usage at ${CHATGPT_USAGE_URL}` : '';
}

/**
 * The reply in a finished event stream. Only `response.completed` is success: a failed response,
 * an error event, or a stream that just ends is a ProviderError, with the status the error's code
 * stands for, so the retry rules treat it as they would the same answer without a stream.
 */
export function readResponsesStream(stream: string, onTextDelta?: (delta: string) => void): Reply {
  const done: Item[] = [];
  type End = { type: string; response?: Item; code?: unknown; message?: unknown };
  let last: End | null = null;
  // The text as it came, handed on only once the response is known to be whole: a response that failed is asked for
  // again, and what it had said by then must not be shown before what the next one says.
  const deltas: string[] = [];
  for (const block of stream.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (data === '' || data === '[DONE]') continue;
    let event: { type?: unknown; item?: unknown; response?: Item };
    try {
      event = JSON.parse(data);
    } catch {
      continue; // half an event, where the stream broke off
    }
    if (event.type === 'response.output_text.delta' && typeof (event as { delta?: unknown }).delta === 'string') deltas.push((event as { delta: string }).delta);
    if (event.type === 'response.output_item.done' && typeof event.item === 'object' && event.item !== null) done.push(event.item as Item);
    if (event.type === 'response.completed' || event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      last = event as End;
    }
  }
  if (last === null) throw new ProviderError('the provider\'s stream ended before the response was complete', null, stream.slice(-2000));
  if (last.type === 'response.failed' || last.type === 'error') {
    const error = (last.type === 'error' ? last : last.response?.error ?? {}) as { code?: unknown; message?: unknown };
    const code = typeof error.code === 'string' ? error.code : 'unknown_error';
    const body = JSON.stringify({ error: { code, message: error.message ?? null } });
    throw new ProviderError(`the provider's response failed: ${code}: ${String(error.message ?? '')}.${hint(body)}`, CODE_STATUS[code] ?? 500, body);
  }
  for (const delta of deltas) onTextDelta?.(delta);
  const sent = last.response?.output;
  const output = (Array.isArray(sent) && sent.length > 0 ? sent as Item[] : done).filter((item) => item.status !== 'in_progress' && item.status !== 'incomplete');
  let text = output.filter((item) => item.type === 'message').map((item) => contentText(item.content as WireContent)).join('');
  let cutOff = false;
  if (last.type === 'response.incomplete') {
    const reason = (last.response?.incomplete_details as { reason?: unknown } | undefined)?.reason;
    text += `${text === '' ? '' : '\n'}${CUT_MARK} ${String(reason ?? 'no reason given')}]`;
    cutOff = reason === 'max_output_tokens';
  }
  const calls = output.filter((item) => item.type === 'function_call');
  // A reasoning item carries its summary as a list of `summary_text` parts; one item per stretch of reasoning.
  const summaries = output.filter((item) => item.type === 'reasoning').map((item) => contentText(
    Array.isArray(item.summary) ? item.summary.flatMap((s: unknown) => [s, { text: '\n\n' }]) : null,
  ));
  const parsedCalls = readCalls(calls.map((c) => ({ id: c.call_id, function: { name: c.name, arguments: c.arguments } })));
  return withExtras(
    { text, toolCalls: cutOff ? [] : parsedCalls, ...(cutOff ? { cutOff, partialCalls: parsedCalls } : {}) },
    readUsage(last.response?.usage), tidyReasoning(summaries.join('')),
  );
}

/** The provider's way of saying it will not give a reasoning summary here: this model, this account, or this route. */
function saysNoSummary(err: unknown): boolean {
  return err instanceof ProviderError && err.status === 400 && /summar|"param":\s*"reasoning/i.test(err.body);
}

export function responsesProvider(cfg: ResponsesConfig): Provider {
  const probe = cacheProbe();
  const workers = new WeakMap<object, typeof probe>();
  function probeFor(scope?: object) {
    if (!scope) return probe;
    let worker = workers.get(scope);
    if (!worker) workers.set(scope, worker = cacheProbe());
    return worker;
  }
  const send = cfg.fetch ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const totalMs = cfg.totalMs ?? Math.max(DEFAULT_TOTAL_MS, timeoutMs);
  const token = async (rejected?: string): Promise<string> => {
    try {
      return await cfg.token(rejected);
    } catch (err) {
      // No sign-in, or it could not be renewed: for the owner to mend, like a bad key.
      throw new ProviderError(`no token for the provider: ${err instanceof Error ? err.message : String(err)}`, 401);
    }
  };
  let summaries = cfg.summaries !== false;
  const say = cfg.pulse ?? ((pulse: Omit<Pulse, 'at'> | null): void => (pulse === null ? rest() : beat(pulse)));
  const once = async (messages: ChatMessage[], tools: ToolSpec[], options?: ProviderCallOptions): Promise<Reply> => {
    // Cancelled before it began, or between the two tries below: no token is asked for and nothing is sent.
    if (options?.signal?.aborted) throw cancelled();
    const limit = outputLimit(options);
    const tell = (pulse: Omit<Pulse, 'at'> | null): void => { if (options?.mayPulse?.() !== false) say(pulse); };
    const { instructions, input } = toResponsesInput(knownFirst(messages), cfg.namespace);
    const first = cfg.promptFirst === true && instructions !== '';
    const body: Record<string, unknown> = { model: cfg.model, input: first ? [{ role: 'developer', content: instructions }, ...input] : input, store: false, stream: true };
    if (limit !== undefined) body.max_output_tokens = limit;
    if (cfg.cacheKey) body.prompt_cache_key = cfg.cacheKey;
    if (!first && instructions !== '') body.instructions = instructions;
    if (tools.length > 0) body.tools = toResponsesTools(tools, cfg.namespace);
    // Without this the reasoning comes back with no summary at all. `auto` is the most detailed one the model has.
    if (summaries) body.reasoning = { summary: 'auto' };
    const post = async (bearer: string): Promise<{ res: Response; text: string }> => {
      const asked = new Date().toISOString();
      // The silence is measured anew from every piece that arrives; the whole has a limit of its own.
      const quiet = new AbortController();
      let silence: ReturnType<typeof setTimeout> | undefined;
      const heard = (): void => { clearTimeout(silence); silence = setTimeout(() => quiet.abort(), timeoutMs); };
      const whole = AbortSignal.timeout(totalMs);
      const signal = AbortSignal.any([quiet.signal, whole, ...(options?.signal ? [options.signal] : [])]);
      heard();
      try {
        // Cancelled while the token was fetched or renewed: the request is not made.
        if (options?.signal?.aborted) throw cancelled();
        if (options?.onCacheProbe) options.onCacheProbe(probeFor(options.cacheProbeScope)({ ...body, input, instructions }));
        tell({ asked, step: 'asked', received: 0 });
        const res = await send(`${cfg.baseUrl().replace(/\/+$/, '')}/responses`, {
          method: 'POST',
          // The user agent is teneral's own name and version (brain/providers.ts): the truth about who is asking.
          headers: { ...(cfg.sessionId ? { 'session-id': cfg.sessionId } : {}), 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${bearer}`, 'user-agent': userAgent() },
          body: JSON.stringify(body),
          signal,
        });
        // The stream is read to its end; the reply is put together afterwards. On the way, the owner's terminal is told where it stands.
        heard();
        if (!res.ok || res.body === null) return { res, text: await res.text() };
        const feed = follower(asked, tell);
        const decoder = new TextDecoder();
        let text = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          // A body that goes on arriving after the request was given up is not read to its end.
          if (signal.aborted) throw new Error('the request was given up');
          heard();
          options?.onFirstByte?.();
          const piece = decoder.decode(chunk, { stream: true });
          text += piece;
          feed(piece);
        }
        return { res, text: text + decoder.decode() };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (options?.signal?.aborted) throw cancelled();
        if (quiet.signal.aborted) throw new ProviderError(`provider timed out after ${timeoutMs / 1000}s with nothing arriving`, null);
        if (whole.aborted) throw new ProviderError(`provider timed out after ${totalMs / 1000}s, with its answer still arriving`, null);
        throw new ProviderError(`provider could not be reached: ${err instanceof Error ? err.message : String(err)}`, null);
      } finally {
        clearTimeout(silence);
        tell(null);
      }
    };
    let bearer = await token();
    let { res, text } = await post(bearer);
    if (options?.signal?.aborted) throw cancelled();
    if (res.status === 401) {
      // The token may have run out or been replaced by another process. One more, then the answer stands.
      const next = await token(bearer);
      if (next !== bearer) ({ res, text } = await post(bearer = next));
    }
    if (!res.ok) throw new ProviderError(`provider answered ${res.status}: ${text.slice(0, 2000)}.${hint(text)}`, res.status, text, retryAfterMs(res));
    return readResponsesStream(text, options?.onTextDelta);
  };
  return async (messages, tools, options) => {
    try {
      return await once(messages, tools, options);
    } catch (err) {
      // A model that does not reason, or an account that may not have summaries, refuses the field.
      // The owner's view of the reasoning is not worth a turn: asked again without, and not asked for after that.
      if (!summaries || !saysNoSummary(err)) throw err;
      summaries = false;
      return once(messages, tools, options);
    }
  };
}

// --- Anthropic's Messages API, with prompt caching ---
//
// The third wire protocol, Anthropic's own. Its compatibility endpoint for chat completions keeps no
// prompt cache, so every request there is read in full; this one is told where to cache. The loop
// hands over the same chat-shaped list; here it becomes `system`, `messages` of content blocks and
// `tools`, and the reply is read from the content blocks. The model's thinking blocks are not kept
// or sent back (the journal has no field for them): leaving all of them out is a history the API
// accepts, where an edited one would not be.

export interface MessagesConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** How often the cache is kept warm after a reply, for how long, and for how long at most to reach a known next wake; for tests. */
  warm?: { everyMs: number; forMs: number; reachMs?: number };
}

/**
 * The Messages cache lives five minutes from the start of the last request that read it. An agent
 * waits longer than that between turns (a clock tick, a reply from someone), and then its whole
 * conversation is written to the cache again, at 1.25 times the input price. Sending the last
 * request again with no output reads it instead, at 0.05 to 0.1 times: about every four and a half
 * minutes, for forty minutes, which covers the gaps Morsel's journal shows between turns (8-10 Dec
 * 2026: 44 of 57 gaps over five minutes were 15-40 minutes). A longer cache lifetime was measured
 * too: writing everything at twice the price saved 5%, keeping warm 27%.
 * When the agent's next wake of its own is known and comes later, the keeping goes on until it: a keeping
 * reads at a tenth of the price of reading anew and a fortieth of writing, so some twenty-five keepings,
 * close to two hours, cost what one writing does. On 11 Dec 2026 Morsel's hourly night ticks each wrote
 * everything anew, for $0.33 an hour where half-hourly ones, kept warm throughout, cost $0.14-0.25.
 */
const REACH_MS = 100 * 60_000;
const WARM = { everyMs: 270_000, forMs: 40 * 60_000, reachMs: REACH_MS };

/** The API version this code was written against: https://platform.claude.com/docs/en/api/versioning. */
const ANTHROPIC_VERSION = '2023-06-01';
/** The output bound when the caller sets none. The model's thinking counts against it too. */
const MESSAGES_MAX_TOKENS = 16_000;

type Block = Record<string, unknown>;
interface Turn { role: 'user' | 'assistant'; content: Block[] }

const imageBlock = (image: Image): Block => ({ type: 'image', source: { type: 'base64', media_type: image.mime, data: image.data } });
const textBlock = (text: string | null | undefined): Block[] => (typeof text === 'string' && text.trim() !== '' ? [{ type: 'text', text }] : []);

/**
 * The list as the Messages API takes it, and where its cache breakpoint goes. A tool's result goes
 * back as a `tool_result` block in a user turn, images and all; turns of one role in a row are one
 * turn. The breakpoint is on the last block before the request's last message: that message is
 * what the agent knows (brain/memory.ts puts it last because it changes often), so everything up
 * to it is what the next request begins with too, and is read from the cache then.
 */
export function toMessagesInput(messages: ChatMessage[]): { system: Block[]; messages: Turn[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').filter((t) => t !== '').join('\n\n');
  // What is known stands last here, as it stands now: the lines of what changed in it since an earlier request would say it twice.
  const rest = messages.filter((m) => m.role !== 'system' && m.place !== 'change');
  const turns: Turn[] = [];
  const add = (role: Turn['role'], blocks: Block[]): void => {
    if (blocks.length === 0) return;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else turns.push({ role, content: blocks });
  };
  const convert = (m: ChatMessage): void => {
    if (m.role === 'user') add('user', [...textBlock(m.content), ...(m.images ?? []).map(imageBlock)]);
    else if (m.role === 'assistant') {
      add('assistant', [...textBlock(m.content), ...(m.tool_calls ?? []).map((call) => {
        const args = parseArgs(call.function.arguments);
        // The API takes a call's input only as an object; what the model wrote that was not one is kept as it was.
        const input = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : { arguments: call.function.arguments };
        return { type: 'tool_use', id: call.id, name: call.function.name, input };
      })]);
    } else if (m.role === 'tool') {
      const content = [...textBlock(m.content), ...(m.images ?? []).map(imageBlock)];
      add('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id ?? '', ...(content.length === 0 ? {} : { content }) }]);
    }
  };
  // Stimuli in a row read as one message, as on the other wires; the last message stays apart, so the breakpoint can stand before it.
  const head = joinedStimuli(rest.slice(0, -1));
  for (const m of head) convert(m);
  const marked = turns.at(-1)?.content.at(-1);
  if (rest.length > 0) convert(rest.at(-1)!);
  if (marked !== undefined) marked.cache_control = { type: 'ephemeral' };
  // A conversation opens with something said to the model, and closes with it: the API takes no reply of its own to go on from.
  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: [{ type: 'text', text: '[what was said before this is not shown]' }] });
  if (turns.at(-1)?.role === 'assistant') turns.push({ role: 'user', content: [{ type: 'text', text: '[go on from where your reply above stops]' }] });
  // The system prompt and the tools before it are the same in every request: cached on their own, apart from the conversation.
  return { system: system === '' ? [] : [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: turns };
}

/** The reply from the content blocks; thinking blocks are left. */
export function readMessagesReply(parsed: { content?: unknown; stop_reason?: unknown; usage?: unknown }): Reply {
  const blocks = Array.isArray(parsed.content) ? parsed.content as Block[] : [];
  const text = blocks.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('');
  const taken = new Set<string>();
  const calls: ToolCall[] = blocks.filter((b) => b.type === 'tool_use').map((b, i) => {
    let id = typeof b.id === 'string' && b.id !== '' ? b.id : `call_${i}`;
    while (taken.has(id)) id = `${id}_${i}`;
    taken.add(id);
    return typeof b.name === 'string' ? { id, name: b.name, args: b.input ?? {} } : { id, name: 'unknown', args: b };
  });
  const cutOff = parsed.stop_reason === 'max_tokens';
  // A refusal is said as a stopped reply is on the other wires: marked, and not continued.
  const stopped = cutOff ? 'length' : parsed.stop_reason === 'refusal' ? 'refusal' : null;
  const u = (typeof parsed.usage === 'object' && parsed.usage !== null ? parsed.usage : {}) as Record<string, unknown>;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  // `input_tokens` is only what came after the last cache breakpoint; what was read from the cache and what was written to it are input as well.
  const usage: Usage | undefined = typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number'
    ? { input: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens), output: n(u.output_tokens), cached: n(u.cache_read_input_tokens) }
    : undefined;
  return withExtras({
    text: stopped !== null ? `${text}${text === '' ? '' : '\n'}${CUT_MARK} ${stopped}]` : text,
    toolCalls: cutOff ? [] : calls, ...(cutOff ? { cutOff, partialCalls: calls } : {}),
  }, usage, undefined);
}

export function messagesProvider(cfg: MessagesConfig): Provider {
  const send = cfg.fetch ?? fetch;
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/messages`;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const warmEvery = cfg.warm ?? WARM;
  let warming: ReturnType<typeof setTimeout> | undefined;
  const stopWarming = (): void => { if (warming !== undefined) clearTimeout(warming); warming = undefined; };
  /** Send `body` again with no output, so the cache it read stays; stop at the first failure, or once the time is past. */
  const keepWarm = (body: Record<string, unknown>, from: number, until: number, said: (usage: Usage) => void): void => {
    const at = Math.max(0, from + warmEvery.everyMs - Date.now());
    if (from + warmEvery.everyMs > until) return;
    warming = setTimeout(() => {
      warming = undefined;
      const started = Date.now();
      void (async () => {
        try {
          const res = await send(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'user-agent': userAgent() },
            body: JSON.stringify({ ...body, max_tokens: 0 }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) return;
          const usage = readMessagesReply(await res.json() as { content?: unknown; usage?: unknown }).usage;
          if (usage !== undefined) try { said(usage); } catch { /* telemetry only */ }
          // A request sent meanwhile took the cache over: its own keeping is the one that goes on.
          if (warming === undefined && current === body) keepWarm(body, started, until, said);
        } catch { /* the next turn writes the cache again, as without keeping */ }
      })();
    }, at);
    (warming as { unref?: () => void }).unref?.();
  };
  let current: Record<string, unknown> | undefined;
  return async (messages, tools, options) => {
    if (options?.signal?.aborted) throw cancelled();
    const started = Date.now();
    if (options?.keepWarm !== undefined) { stopWarming(); current = undefined; }
    const { system, messages: turns } = toMessagesInput(messages);
    const body: Record<string, unknown> = { model: cfg.model, max_tokens: outputLimit(options) ?? MESSAGES_MAX_TOKENS, messages: turns };
    if (system.length > 0) body.system = system;
    if (tools.length > 0) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let res: Response;
    let text: string;
    try {
      res = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'user-agent': userAgent() },
        body: JSON.stringify(body),
        signal,
      });
      options?.onFirstByte?.();
      text = await res.text();
    } catch (err) {
      if (options?.signal?.aborted) throw cancelled();
      if (signal.aborted) throw new ProviderError(`provider timed out after ${timeoutMs / 1000}s`, null);
      throw new ProviderError(`provider could not be reached: ${err instanceof Error ? err.message : String(err)}`, null);
    }
    if (!res.ok) throw new ProviderError(`provider answered ${res.status}: ${text.slice(0, 2000)}`, res.status, text, retryAfterMs(res));
    let parsed: { content?: unknown; stop_reason?: unknown; usage?: unknown } | null;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderError(`provider reply is not JSON: ${text.slice(0, 2000)}`, res.status, text);
    }
    if (parsed === null || !Array.isArray(parsed.content)) throw new ProviderError(`provider reply has no content: ${text.slice(0, 2000)}`, res.status, text);
    if (options?.keepWarm !== undefined) {
      // The request ends before the breakpoint on its last message: kept as it is, that message would be paid in full each time.
      const last = turns.at(-1)?.content.at(-1);
      if (last !== undefined && last.cache_control === undefined) last.cache_control = { type: 'ephemeral' };
      current = body;
      let wake: number | undefined;
      try { wake = options.nextWake?.(); } catch { wake = undefined; }
      // A minute past the wake, so the turn it begins still finds the cache.
      const reach = wake !== undefined && wake > started && wake - started <= (warmEvery.reachMs ?? REACH_MS) ? wake + 60_000 : 0;
      keepWarm(body, started, Math.max(started + warmEvery.forMs, reach), options.keepWarm);
    }
    return readMessagesReply(parsed);
  };
}

/**
 * The provider this environment describes. `TENERAL_PROVIDER` names an entry of the stem's table
 * (brain/providers.ts); unset or unknown, it is chat-completions with a key, as it always was.
 *
 * A key in `TENERAL_API_KEY` is always used as it is, at `TENERAL_BASE_URL`: that is how the smoke
 * gate hands a body a dummy token. Only with no key does a sign-in provider open the owner's
 * stored sign-in, and then the address comes from that file as well, never from the environment,
 * so the owner's token cannot be pointed anywhere else by a variable. The token is held in memory
 * only: never in the environment, the journal or the workspace.
 *
 * The stem's setup (keeper/setup.ts) calls this too, for its test request. Keep its shape.
 */
export function connect(env: Record<string, string | undefined>, send?: typeof fetch): Provider {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const entry = providerFor(env.TENERAL_PROVIDER);
  const model = need('TENERAL_MODEL');
  if (entry.wire === 'messages') return timedProvider(messagesProvider({ baseUrl: need('TENERAL_BASE_URL'), apiKey: need('TENERAL_API_KEY'), model, fetch: send }));
  if (entry.wire === 'chat') return timedProvider(openAiProvider({
    baseUrl: need('TENERAL_BASE_URL'), apiKey: need('TENERAL_API_KEY'), model, fetch: send,
    limitField: entry.id === 'anthropic' ? 'max_tokens' : 'max_completion_tokens',
  }));
  const cacheKey = env.TENERAL_ID;
  const namespace = entry.tools === 'namespace' ? 'teneral' : undefined;
  const { promptFirst } = entry;
  if (entry.auth === 'key' || env.TENERAL_API_KEY) {
    const baseUrl = need('TENERAL_BASE_URL');
    const key = need('TENERAL_API_KEY');
    return timedProvider(responsesProvider({ baseUrl: () => baseUrl, token: async () => key, model, namespace, promptFirst, cacheKey, fetch: send }));
  }
  const dir = need('TENERAL_AUTH');
  return timedProvider(responsesProvider({
    baseUrl: () => apiBase(dir, entry.id), token: (rejected) => accessToken(dir, { id: entry.id, rejected }), model, namespace, promptFirst, cacheKey, sessionId: env.TENERAL_ID, fetch: send,
  }));
}
