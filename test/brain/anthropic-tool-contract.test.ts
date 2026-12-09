import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kitTool } from '../../body/kit-tools';
import { KIT_API, kitHash, loadKits, writeInstalled } from '../../body/kits';
import { scriptTool } from '../../body/script';
import { SKILL_TOOLS } from '../../body/skill-tools';
import { Subagents, subagentTool } from '../../body/subagents';
import { TOOLS } from '../../body/tools';
import { connect } from '../../brain/provider';
import { findProvider } from '../../brain/providers';

// Exercise serialization, not server acceptance. No listener, remote model, or tool dispatch.
test('Anthropic Messages carries the body and installed kit schemas as tools with input schemas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anthropic-contract-'));
  try {
    const entry = findProvider('anthropic')!;
    const model = entry.models[0]!;
    const requests: Request[] = [];
    const provider = connect({ TENERAL_PROVIDER: entry.id, TENERAL_MODEL: model, TENERAL_BASE_URL: entry.baseUrl!, TENERAL_API_KEY: 'offline' }, (async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    }) as typeof fetch);
    // Same construction order as body/main.ts, including the script's dynamic list of callable tools.
    const subagents = new Subagents({ provider, journal: join(dir, 'journal'), gen: 'test', notes: () => [], workspace: dir, dir, tools: TOOLS, budgetChars: 4096, drivers: [], id: 'test' });
    const core = [...TOOLS, ...SKILL_TOOLS, subagentTool(subagents), kitTool(dir)];
    const own = [...core, scriptTool(core)];
    const kit = join(dir, 'echo');
    mkdirSync(kit);
    writeFileSync(join(kit, 'kit.json'), JSON.stringify({ name: 'echo', version: '1.0.0', api: KIT_API, entry: 'index.ts' }));
    writeFileSync(join(kit, 'index.ts'), `export default { tools: [{
      spec: { name: 'echo_text', description: 'Echo a line.', parameters: {
        type: 'object', properties: { text: { type: 'string' } }, required: ['text']
      } }, run: async ({ text }) => text
    }] };`);
    writeInstalled(dir, { echo: { version: '1.0.0', source: 'fixture', commit: 'fixture', sha256: kitHash(kit) } });
    const kits = await loadKits(dir, { workspace: dir, journal: join(dir, 'journal') }, own.map(t => t.spec.name));
    expect(kits.problems).toEqual([]);
    const extra = kits.loaded.flatMap(k => k.tools);
    expect(extra.map(t => t.spec.name)).toEqual(['echo_text']);
    const specs = [...own, ...extra].map(t => t.spec);
    const messages = [{ role: 'user' as const, content: 'hello' }];
    await provider(messages, specs, { maxOutputTokens: 256 });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers.get('x-api-key')).toBe('offline');
    expect(req.headers.get('anthropic-version')).toBe('2023-06-01');
    expect(req.headers.has('authorization')).toBe(false);
    const body = await req.json();
    expect(body).toEqual({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], max_tokens: 256,
      tools: specs.map(spec => ({ name: spec.name, description: spec.description, input_schema: spec.parameters })) });
    // https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
    const names = new Set<string>();
    for (const spec of body.tools) {
      expect(spec.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
      expect(spec.description).toBeString();
      expect(spec.input_schema.type).toBe('object');
      names.add(spec.name);
    }
    expect(names.size).toBe(specs.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
