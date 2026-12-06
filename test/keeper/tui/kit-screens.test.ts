import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKitSettings } from '../../../body/kit-settings';
import { kitHash } from '../../../body/kits';
import { kitRows, runKitScreens } from '../../../keeper/tui/kit-setup';
import { fakeTerm } from './vt';

// The kits' screens, driven as an owner would: keys in, and the screen read back as text.

const ENTER = '\r', DOWN = '\x1b[B';
function install(kits: Record<string, { manifest: Record<string, unknown>; files?: Record<string, string> }>): string {
  const root = mkdtempSync(join(tmpdir(), 'kit-screens-'));
  const installed: Record<string, unknown> = {};
  for (const [name, kit] of Object.entries(kits)) {
    const dir = join(root, '.teneral', 'kits', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name, version: '1.0.0', api: 2, ...kit.manifest }));
    for (const [file, text] of Object.entries(kit.files ?? {})) { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text, { mode: 0o755 }); }
    installed[name] = { version: '1.0.0', source: 's', commit: 'c', sha256: kitHash(dir) };
  }
  writeFileSync(join(root, '.teneral', 'kits', '.installed.json'), JSON.stringify(installed));
  return root;
}
const KITS = {
  code: { manifest: { description: 'Read a codebase without reading files whole.' } },
  chat: {
    manifest: {
      description: 'Take part in a Toy organization as a member.',
      setup: { title: 'Toy chat', about: 'The agent takes part there through an account of its own.', module: 'setup.ts', steps: [
        { note: 'Make a bot for it in Personal settings, Bots.' },
        { ask: 'site', label: 'The address of your organization', hint: 'https://example.toy' },
        { secret: 'api_key', label: 'Its API key' },
        { check: 'account', says: 'Asking whose account that is' },
        { confirm: 'groups', label: 'May it be added to groups?' },
      ] },
    },
    files: { 'setup.ts': 'export const checks = { account: (v) => v.api_key === "good" ? { ok: true, said: ["Connected: Toy Bot, a bot, in " + new URL(v.site).host + "."], left: ["Add the bot to the channels it is to take part in."] } : { ok: false, why: "the organization does not know this key" } };' },
  },
  worker: { manifest: { description: 'A coding worker.', bin: 'bin', setup: { title: 'Toy worker', steps: [{ run: ['toy', 'login'], label: 'Sign it in', how: 'It shows a one-time code.', env: { TOY_HOME: '{profile}' }, proof: 'auth.json' }] } }, files: { 'bin/toy': '#!/bin/sh\n' } },
};

test('the list shows how each kit stands, those that wait for the owner first; a kit is set up page by page and the list says so after', async () => {
  const root = install(KITS);
  try {
    expect(kitRows(root, ['code']).map((row) => [row.name, row.status, row.primal])).toEqual([['chat', 'needed', false], ['worker', 'needed', false], ['code', 'none', true]]);
    const term = fakeTerm(90, 30);
    const ran: string[][] = [];
    const status = runKitScreens({ root, primal: ['code'], term, run: async (argv, env) => { ran.push(argv); writeFileSync(join(env.TOY_HOME!, 'auth.json'), '{}'); return 0; } }, { now: () => 0, abort: () => {} });
    const see = async (what: string): Promise<string> => {
      for (let i = 0; i < 1000 && !term.vt.text().includes(what); i++) await Bun.sleep(5);
      if (!term.vt.text().includes(what)) throw new Error(`the screen never showed ${what}. It shows:\n${term.vt.text()}`);
      return term.vt.text();
    };
    const press = (bytes: string) => { term.type(bytes); };
    const list = await see('2 wait for something only you can give');
    expect(list).toContain('needs you');
    expect(list).toContain('asks nothing');
    expect(list).toContain('primal');
    expect(list).toContain('Take part in a Toy organization as a member.');
    press(ENTER);
    // What the kit said first stands with its first question.
    const first = await see('The address of your organization (https://example.toy)');
    expect(first).toContain('The agent takes part there through an account of its own.');
    expect(first).toContain('Make a bot for it in Personal settings, Bots.');
    press('https://toy.example'); press(ENTER);
    await see('Its API key');
    press('bad'); press(ENTER);
    const refused = await see('It did not work: the organization does not know this key');
    expect(refused).not.toContain('bad');
    press(ENTER);
    // Asked again: the address is kept with Enter, the key is typed anew and never drawn.
    await see('Enter keeps: https://toy.example');
    press(ENTER);
    await see('Its API key');
    press('good');
    const typing = term.vt.text();
    expect(typing).not.toContain('good');
    press(ENTER);
    await see('May it be added to groups?');
    press('y');
    const done = await see('Connected: Toy Bot, a bot, in toy.example.');
    expect(done).toContain('What is left, and is done elsewhere:');
    expect(done).toContain('Add the bot to the channels it is to take part in.');
    expect(readKitSettings(join(root, '.teneral', 'auth'), 'chat')).toEqual({ site: 'https://toy.example', api_key: 'good', groups: 'yes' });
    press(ENTER);
    // Back at the list, the kit is set up and the one that still waits is first.
    const after = await see('One waits for something only you can give');
    expect(after).toContain('set up');
    press(ENTER);
    const signIn = await see('Sign it in');
    expect(signIn).toContain('It shows a one-time code.');
    press(ENTER);
    await see('Sign it in: done.');
    expect(ran).toEqual([[join(root, '.teneral', 'kits', 'worker', 'bin', 'toy'), 'login']]);
    press(ENTER);
    await see('None of them waits for you');
    press('q');
    expect(await status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an address alone on a line of a note is written whole from the first column, to be selected as one line', async () => {
  const address = `https://toy.example/sign-in?client=abc&back=${'x'.repeat(120)}`;
  const root = install({ link: { manifest: { description: 'A toy.', setup: { title: 'Toy link', steps: [{ ask: 'client', label: 'Its client' }, { note: 'Open this address:\nhttps://toy.example/sign-in?client={client}&back=' + 'x'.repeat(120) + '\nand come back.' }, { ask: 'back', label: 'What came back' }] } } } });
  try {
    const term = fakeTerm(80, 24);
    void runKitScreens({ root, primal: [], term, run: async () => 0 }, { now: () => 0, abort: () => {} });
    const see = async (what: string): Promise<string> => { for (let i = 0; i < 1000 && !term.vt.text().includes(what); i++) await Bun.sleep(5); return term.vt.text(); };
    await see('needs you');
    term.type(ENTER);
    await see('Its client');
    term.type(`abc${ENTER}`);
    const page = (await see('What came back')).split('\n');
    const at = page.findIndex((line) => line.startsWith('https://'));
    expect(at).toBeGreaterThan(0);
    // The terminal wrapped it by itself: its rows, joined, are the address and nothing else.
    expect(page.slice(at, at + Math.ceil(address.length / 80)).join('')).toBe(address);
    expect(page.join('\n')).toContain('  and come back.');
    term.type('\x03');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
