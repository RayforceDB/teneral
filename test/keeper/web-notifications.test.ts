import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent } from '../../brain/journal';
import { web } from '../../keeper/web/server';
import type { Frame } from '../../keeper/web/state';

test('an open browser catches up on the periodic frame even without a directory notification', async () => {
  const root = mkdtempSync(join(tmpdir(), 'keeper-no-watch-'));
  try {
    // onChange cannot mkdir or watch either path. Restoring memory below does not install a watch.
    const memory = join(root, 'memory');
    writeFileSync(memory, '');
    writeFileSync(join(root, '.teneral'), '');
    const page = await web({ root, host: '127.0.0.1', port: 4100, secret: 'fixture', env: {} });
    try {
      const events = await page.fetch(new Request(new URL('/events', page.address), { headers: { cookie: 'teneral_web=fixture' } }));
      expect(events.headers.get('content-type')).toContain('text/event-stream');
      const stream = events.body!.getReader();
      const next = async (): Promise<Frame> => JSON.parse(new TextDecoder().decode((await stream.read()).value).slice(6));
      try {
        expect((await next()).reset).toBe(true);
        unlinkSync(memory);
        appendEvent(join(memory, 'journal.jsonl'), 'g1', { type: 'stimulus', source: 'terminal', text: 'after connecting' });
        // A liveness frame may already be queued from before the append.
        let update = await next();
        if (!update.entries.length) update = await next();
        expect(update.reset).toBeUndefined();
        expect(update.entries.map(x => x.e)).toContainEqual(expect.objectContaining({ kind: 'owner', text: 'after connecting' }));
      } finally { await stream.cancel(); }
    } finally { page.stop(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10_000);
