import type { ChatMessage } from './provider';

// Positions are UTF-16 offsets in journaled tool output, before wire encoding.
// A triple excludes [headEnd, tailStart). Null: synthetic or transformed
// (e.g. image markers). A receipt never grants access to withdrawn events.
type Span = readonly [string] | readonly [string, number, number] | null;
const origins = new WeakMap<ChatMessage, Span>();

export function trackResult(message: ChatMessage, id: string): void {
  origins.set(message, [id]);
}

export function cutResult(message: ChatMessage, headEnd: number, tailStart: number): void {
  const span = origins.get(message);
  if (span) origins.set(message, [span[0], headEnd, tailStart]);
}

export function toolSpans(messages: readonly ChatMessage[]): Span[] {
  const spans: Span[] = [];
  for (const m of messages) if (m.role === 'tool') spans.push(origins.get(m) ?? null);
  return spans;
}

// Within one turn, reuse only an identical prefix of the previous marker.
// The first attempt of each turn stands alone, even on a warm layout.
export function spanRecorder() {
  let previous: Span[] = [];
  return (messages: readonly ChatMessage[], prior?: string) => {
    const spans = toolSpans(messages);
    let keep = 0;
    if (prior) for (const s of spans) {
      const p = previous[keep];
      if (p === undefined || p?.[0] !== s?.[0] || p?.[1] !== s?.[1] || p?.[2] !== s?.[2]) break;
      keep++;
    }
    previous = spans;
    return keep ? { prior, keep, append: spans.slice(keep) } : { append: spans };
  };
}
