import { createHash } from 'node:crypto';
import type { JournalEvent } from '../brain/journal';
import type { Past } from '../brain/past';

/** Adapter attestation, never derived from message words, place or display name. */
export interface PrivateAudience { audience: 'one-to-one'; conversationId: string }
export interface PrivateRoute { key: string; message: string; sender?: string }
export const PRIVATE_ROUTE_KIND = 'chat.private-route.v1';
export function privateRoute(service: string, sender: string | undefined, message: number, route?: PrivateAudience): PrivateRoute | undefined {
  if (route?.audience !== 'one-to-one' || typeof route.conversationId !== 'string' || !route.conversationId.trim() || route.conversationId.length > 512 ||
      typeof sender !== 'string' || !sender.trim() || sender.length > 512 || !Number.isSafeInteger(message) || message < 0) return;
  return { sender, key: createHash('sha256').update(JSON.stringify([service, sender, route.conversationId])).digest('hex'), message: String(message) };
}

export function routeFor(past: Past, stimulus: JournalEvent): PrivateRoute | undefined {
  for (const note of past.notes([PRIVATE_ROUTE_KIND]).toReversed()) {
    if (note.type !== 'note') continue;
    const data = note.data as Partial<PrivateRoute> & { stimulus?: string } | null;
    if (data?.stimulus === stimulus.id && typeof data.key === 'string' && /^[a-f0-9]{64}$/.test(data.key) && typeof data.message === 'string' && /^\d{1,16}$/.test(data.message)) return { key: data.key, message: data.message, ...(typeof data.sender === 'string' ? {sender:data.sender} : {}) };
  }
}
