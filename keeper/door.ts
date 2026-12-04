import { existsSync } from 'node:fs';
import { doorAt } from '../body/door';

// The owner's tools ask the running body about its past (body/door.ts): one line of JSON to its
// socket, one line back. With no body running there is nobody to ask, and that is said.

export class NoBody extends Error {}

/** Asks the body one thing. Rejects with `NoBody` when none is running here, and with what the body said when it would not answer. */
export async function askBody<T = unknown>(journal: string, ask: string, args: Record<string, unknown> = {}, waitMs = 15_000): Promise<T> {
  const path = doorAt(journal);
  if (!existsSync(path)) throw new NoBody('the agent is not running, or runs a generation from before it answered its owner\'s tools');
  return await new Promise<T>((resolve, reject) => {
    let text = '';
    let done = false;
    const end = (act: () => void): void => { if (done) return; done = true; clearTimeout(timer); act(); };
    const timer = setTimeout(() => end(() => reject(new Error(`the agent did not answer within ${Math.round(waitMs / 1000)} s`))), waitMs);
    Bun.connect({
      unix: path,
      socket: {
        open(socket) { socket.write(`${JSON.stringify({ ask, args })}\n`); },
        data(socket, chunk) {
          text += Buffer.from(chunk).toString('utf8');
          const at = text.indexOf('\n');
          if (at < 0) return;
          // Settled before the socket is ended: its closing is told at once, and would be taken for no answer.
          end(() => {
            try {
              const reply = JSON.parse(text.slice(0, at)) as { ok?: boolean; answer?: T; why?: string };
              if (reply.ok === true) resolve(reply.answer as T); else reject(new Error(reply.why ?? 'the agent would not answer'));
            } catch { reject(new Error('the agent answered with something that is no answer')); }
          });
          socket.end();
        },
        close() { end(() => reject(new NoBody('the agent closed the door before it answered'))); },
        error(_socket, err) { end(() => reject(new NoBody(`the agent could not be asked: ${err.message}`))); },
        connectError(_socket, err) { end(() => reject(new NoBody(`the agent could not be asked: ${err.message}`))); },
      },
    }).catch((err: unknown) => end(() => reject(new NoBody(`the agent could not be asked: ${err instanceof Error ? err.message : String(err)}`))));
  });
}
