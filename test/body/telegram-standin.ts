// A stand-in for Telegram's Bot API, for the tests of the adapter and of its tools: a server on
// this machine that keeps what it was asked and answers as the tests tell it to. It holds updates
// as the service does: what a request for updates names as wanted from is given, and everything
// before that is taken for received and forgotten. Nothing here ever reaches the real service.

/** A token of the right form that opens nothing. */
export const TOKEN = '123456789:AAstandInTokenThatOpensNothing_0123456';
export const BOT = { id: 99, is_bot: true, first_name: 'Mica', username: 'mica_bot', can_read_all_group_messages: false };

export interface Asked { method: string; params: Record<string, any> }

export function refused(status: number, description: string, parameters?: Record<string, unknown>): Response {
  return Response.json({ ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) }, { status });
}

export function standIn() {
  const asked: Asked[] = [];
  const files = new Map<string, { bytes: Uint8Array; type: string }>();
  let updates: Record<string, any>[] = [];
  let answer: (method: string, params: Record<string, any>) => unknown = () => undefined;
  let sent = 500;
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const file = new RegExp(`^/file/bot${TOKEN}/(.+)$`).exec(url.pathname);
      if (file !== null) {
        const held = files.get(file[1]!);
        return held === undefined ? new Response('not found', { status: 404 }) : new Response(new Blob([new Uint8Array(held.bytes)]), { headers: { 'content-type': held.type } });
      }
      const call = new RegExp(`^/bot${TOKEN}/([A-Za-z]+)$`).exec(url.pathname);
      if (call === null) return refused(401, 'Unauthorized');
      const method = call[1]!;
      let params: Record<string, any> = {};
      if ((request.headers.get('content-type') ?? '').includes('multipart/form-data')) {
        for (const [name, value] of await request.formData()) params[name] = typeof value === 'string' ? value : { file: value.name, bytes: value.size };
      } else params = await request.json().catch(() => ({})) as Record<string, any>;
      asked.push({ method, params });
      const made = answer(method, params);
      if (made instanceof Response) return made;
      if (made !== undefined) return Response.json({ ok: true, result: made });
      if (method === 'getMe') return Response.json({ ok: true, result: BOT });
      if (method === 'getUpdates') {
        if (Number.isSafeInteger(params.offset)) updates = updates.filter((u) => u.update_id >= params.offset);
        return Response.json({ ok: true, result: updates });
      }
      if (method === 'getFile') return Response.json({ ok: true, result: { file_id: params.file_id, file_path: `files/${params.file_id}.bin`, file_size: files.get(`files/${params.file_id}.bin`)?.bytes.length ?? 0 } });
      if (/^(send(Message|Photo|Document)|editMessage(Text|Caption))$/.test(method)) return Response.json({ ok: true, result: { message_id: method.startsWith('send') ? ++sent : Number(params.message_id), chat: { id: Number(params.chat_id) } } });
      return Response.json({ ok: true, result: true });
    },
  });
  const api = `http://127.0.0.1:${server.port}`;
  return {
    api, asked, files,
    credentials: () => ({ token: TOKEN, api }),
    /** Something happened at the service: it waits there until it is taken. */
    push: (...more: Record<string, any>[]): void => { updates.push(...more); },
    waiting: (): number[] => updates.map((u) => u.update_id),
    /** Answers the calls it returns something for; undefined leaves a call to the stand-in's own answer. */
    answer: (how: (method: string, params: Record<string, any>) => unknown): void => { answer = how; },
    calls: (method: string): Asked[] => asked.filter((a) => a.method === method),
    stop: (): void => { void server.stop(true); },
  };
}

/** People and places of the tests. */
export const ANN = { id: 7, is_bot: false, first_name: 'Ann', username: 'ann' };
export const OWNER = { id: 4242, is_bot: false, first_name: 'Anton' };
export const PRIVATE = (who: { id: number; first_name: string }) => ({ id: who.id, type: 'private', first_name: who.first_name });
export const GROUP = { id: -1001234, type: 'supergroup', title: 'Engineering' };
