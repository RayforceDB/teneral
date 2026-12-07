import { createHash, randomUUID } from 'node:crypto';
import { appendEvent } from '../brain/journal';
import { hasEmbeddedQuestionMark, named, wholeQuestionMarks, QUESTION_DELIVERY_KIND, type Intention } from '../brain/known';
import { pastOf } from './asked';
import type { ToolContext } from './tools';

/** An address alone or a single labelled address, never an address embedded in instructions. */
export function addressed(to: string | undefined, address: string): boolean {
  if (!to) return false;
  const { name, who } = named(to);
  return to === address || (who === address && !/[:(),]/.test(name));
}

/** Resolve before transmission, against the entire outgoing text. Splitting cannot turn a
 * substring into an eligible mark. Each confirmed part must itself carry the whole mark. */
export function visibleQuestions(ctx: ToolContext, content: string, eligible: (i: Intention) => boolean) {
  const links = new Map<string, string>();
  if (typeof content !== 'string') return () => [];
  const found = wholeQuestionMarks(content);
  if (!found.size) return () => [];
  // A cut could expose a substring of a longer token as a standalone mark. If the
  // same spelling occurs both ways we cannot attribute it to a part reliably.
  for (const mark of found) if (hasEmbeddedQuestionMark(content, mark)) found.delete(mark);
  if (found.size) {
    const held = pastOf(ctx).known().intentions;
    for (const mark of found) {
      const matches = held.filter(i => i.mark === mark);
      const i = matches[0];
      if (matches.length === 1 && i?.origin === 'ask' && i.waits && !i.ended && eligible(i)) links.set(mark, i.id);
    }
  }
  return (part: string) => [...wholeQuestionMarks(part)].flatMap(m => links.has(m) ? [links.get(m)!] : []);
}

export function questionDelivery(ctx: ToolContext, intent: string = randomUUID()) {
  const delivery = createHash('sha256').update(intent).digest('hex');
  const reported = new Set<string>();
  return (ids: string[]) => {
    for (const intention of ids) {
      if (reported.has(intention)) continue;
      try {
        appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: QUESTION_DELIVERY_KIND, data: { delivery, intention } });
      } catch {
        throw new Error('Part already sent, but question proof could not be recorded; do not resend.');
      }
      reported.add(intention);
    }
  };
}
