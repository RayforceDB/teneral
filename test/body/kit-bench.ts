import { OVERHEARD_KIND } from '../../heart/glance';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import type { ChatMessage, Mode, Speaker } from '../../body/chat';
import { IMAGE_MAX_BYTES } from '../../body/images';
import { kitCore, type KitCore } from '../../body/kit-core';
import { writeKitSettings } from '../../body/kit-settings';
import { KIT_API } from '../../body/kits';
import type { Stimulus } from '../../body/sensors';
import type { ToolContext } from '../../body/tools';
import { journalPast } from '../../brain/past';

// A bench for a kit's own tests: the body's real core (body/kit-core.ts) over a journal in a
// directory of its own, with no model and no other sensor. A kit lies in another repository and
// imports nothing of the body; its tests import this file from a checkout of the species, hand the
// kit `core`, and see what the agent would have been told (`got`), what the body would have said
// (`logs`) and what the journal holds. The chat engine and the chat tools are the real ones, so a
// kit is tested with the attention, the wording and the hands it will have in an agent.

export interface BenchOptions {
  /** Where the owner's sign-ins are, with what was answered when the kit was set up. */
  auth?: string;
  /** What the owner answered when the kit was set up: kept where the kit reads it, among sign-ins made for this bench when `auth` names none. */
  settings?: Record<string, string>;
  /** The addresses that are of the agent's own work: an event about any other is set down and not told. Left out, every event is told. */
  concerns?: (address: string) => boolean;
  /** Where the species is published, for a kit that follows it. */
  species?: { url: string; branch: string };
  /** A directory to go on in, as a body that starts again does: the journal there is read, not begun. */
  dir?: string;
  /** The owner's accounts and their pairing, when a test brings its own; otherwise the accounts added to `paired`. */
  owners?: { is: (id: string) => boolean; claim: (m: ChatMessage) => boolean; any: () => boolean };
  who?: (speakers: Speaker[]) => string;
  mode?: (channel: { id: string; name: string }) => Mode;
  entered?: (place: { id: string; name: string }, members: { id: string; name: string; bot?: boolean }[] | null) => string;
  heard?: (m: ChatMessage, how: 'own' | 'dm' | 'mention' | 'quote' | 'name' | 'follow' | 'none') => void;
  keepImage?: (bytes: Buffer) => Promise<string>;
  peer?: (sender: { id: string; name: string }) => boolean;
  /** Stands in for the journal: thrown from, the stimulus was not taken. */
  emit?: (s: Stimulus) => void;
  /**
   * A journal the test holds itself, in place of the bench's file: what it reads is `events`, as
   * they are at each asking, a stimulus goes to `emit` alone, and a note to `note`. For a test that
   * decides what the journal holds, such as one of a body that ended before something was set down.
   */
  held?: { events: () => JournalEvent[]; note?: (kind: string, data: unknown) => void };
  /** A database for the kit's own tables (`core.db`): a real one, or a function that gives it or null while it is away. Without it a kit that asks for a database is refused, as where there is none. */
  ray?: import('../../brain/ray').Ray | (() => import('../../brain/ray').Ray | null);
  /** Stands in for the model a kit asks by itself (`core.model`): given the system text and the prompt, gives the reply. */
  model?: (system: string, prompt: string) => string | Promise<string>;
}

export function bench(kit: string, manifest: Record<string, unknown>, o: BenchOptions = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'teneral-kit-bench-'));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const journal = join(dir, 'journal.jsonl');
  if (o.dir === undefined) appendEvent(journal, 'g', { type: 'stimulus', source: 'birth', text: 'Hello.' });
  const auth = o.auth ?? (o.settings === undefined ? undefined : join(dir, 'auth'));
  if (auth !== undefined && o.settings !== undefined) writeKitSettings(auth, kit, o.settings);
  const got: Stimulus[] = [];
  const logs: string[] = [];
  const paired = new Set<string>();
  /** The kind of worker the kit brought, with what a tier is for it. */
  const workers: { driver: import('../../body/driver').Driver; tiers: unknown }[] = [];
  const events = (): JournalEvent[] => (o.held ? o.held.events() : readEvents(journal));
  const made = kitCore(kit, {
    api: KIT_API, id: 'bench',
    // As body/main.ts does: what is to be glanced at is set down as overheard, not journaled as a stimulus.
    emit: () => (s) => { if (o.emit) o.emit(s); if (!o.held) appendEvent(journal, 'g', s.overheard === undefined ? { type: 'stimulus', ...s } : { type: 'note', kind: OVERHEARD_KIND, data: { source: s.source, text: s.text, lines: s.overheard } }); got.push(s); },
    owners: () => o.owners ?? { is: (id) => paired.has(id), claim: () => false, any: () => paired.size > 0 },
    who: (_service, speakers) => o.who?.(speakers) ?? '',
    peer: () => (sender) => o.peer?.(sender) ?? false,
    mode: (_service, channel) => o.mode?.(channel) ?? 'ambient',
    heard: () => (m, how) => { o.heard?.(m, how); },
    delivered: (sources) => events().filter((e) => (e.type === 'stimulus' && sources.includes(e.source)) || (e.type === 'note' && e.kind === OVERHEARD_KIND)),
    concerns: (address) => o.concerns?.(address) ?? true,
    entered: (_service, place, members) => o.entered?.(place, members) ?? '',
    notes: { put: (kind, data) => { if (o.held) o.held.note?.(kind, data); else appendEvent(journal, 'g', { type: 'note', kind, data }); }, all: (kind) => events().filter((e) => e.type === 'note' && e.kind === kind) },
    keepImage: o.keepImage ?? (async () => { throw new Error('this bench keeps no pictures'); }),
    imageMaxBytes: IMAGE_MAX_BYTES,
    species: () => o.species ?? null,
    auth,
    gen: 'g', worker: (driver, tiers) => { workers.push({ driver, tiers }); return () => { workers.splice(0); }; },
    say: (line) => { logs.push(line); },
    ...(o.model === undefined ? {} : { model: async (messages: { content?: string | null }[]) => ({ text: await o.model!(messages[0]?.content ?? '', messages[1]?.content ?? ''), usage: { input: 10, output: 5 } }) }),
    ...(o.ray === undefined ? {} : { base: { ray: () => (typeof o.ray === 'function' ? o.ray() : o.ray ?? null), memory: dir } }),
  });
  return {
    core: made.core as KitCore, dispose: made.dispose,
    /** Where the bench lies. The test that made it takes it away when it is done. */
    dir, workspace, journal, got, logs, paired, events, workers,
    /** What the body's tools are run with here. */
    ctx: { workspace, journal, past: journalPast(journal), gen: 'g' } as ToolContext,
    /** What the kit set down of one kind, oldest first. */
    notes: (kind: string): unknown[] => events().flatMap((e) => (e.type === 'note' && e.kind === kind ? [e.data] : [])),
    /** A stimulus as the kit's sensor would have journaled it, for a test of the hands alone. */
    shown: (text: string, owner = false): void => { appendEvent(journal, 'g', { type: 'stimulus', source: `${owner ? 'owner' : 'agent'}:${kit}`, text }); },
  };
}
