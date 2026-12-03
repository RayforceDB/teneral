import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The owner's channel: `.teneral/owner/`, one file per line typed, holding that line as plain text.
// The body reads the files in name order, takes each as a typed line and removes it. Nothing is
// signed: whoever may write to the directory is the owner. `inbox/` is a different thing, for
// everyone else, and what arrives there is not trusted.
//
// One other thing travels here: an interrupt, which asks the body to stop the turn in progress. It
// is a file of its own kind, told apart by the end of its name and holding nothing. A line is
// always written under a name ending in `.txt`, so no text, whatever it says, can be taken for an
// interrupt. A body from before interrupts reads the file as an empty line and drops it.
//
// A third thing is the owner's word about the agent's memory (brain/owned.ts): pin a stretch, withdraw a
// memory, take the conversation back. It is for the body, which journals it, but it is no line: its
// name starts with a dot, so a body from before it passes it over like every such name, and ends in
// `.memory`. It holds the word as JSON, and is read as nothing more than that.

// A fourth thing is a pairing code (body/pairing.ts): the owner asks for one of their accounts in a
// chat service to be taken as theirs, and proves the account by sending the code from it. Like a
// word about memory it is for the body and is no line: a dot in front, `.pairing` at the end, JSON
// inside. It is never journaled, so the model does not see the code.

/** What the name of an interrupt ends with. */
export const INTERRUPT_SUFFIX = '.interrupt';
/** What the name of a word about the agent's memory ends with. */
export const MEMORY_SUFFIX = '.memory';
/** What the name of a pairing code ends with. */
export const PAIRING_SUFFIX = '.pairing';

let lastMs = 0;
let count = 0;

/** A file name that sorts after every name this process made before it, also within one millisecond and when the clock steps back. */
function nextName(suffix = '.txt'): string {
  const now = Math.max(Date.now(), lastMs);
  count = now === lastMs ? count + 1 : 0;
  lastMs = now;
  // Time, then the count within that millisecond, both padded so that names sort as numbers do.
  // The pid only keeps two writers apart; between them, the order within a millisecond is no one's.
  return `${String(now).padStart(15, '0')}-${String(count).padStart(6, '0')}-${process.pid}${suffix}`;
}

/**
 * Leave one line for the agent, as its owner. Written under a dot-prefixed name, which the
 * reader skips, and renamed: the line appears whole or not at all. Returns the file's name.
 */
export function tell(dir: string, text: string): string {
  if (text.trim() === '') throw new Error('there is nothing in that line');
  mkdirSync(dir, { recursive: true });
  const name = nextName();
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, join(dir, name));
  return name;
}

/**
 * Ask the agent, as its owner, to stop the turn in progress. The body acts on it only while a turn
 * is running or owed, and drops it otherwise (body/main.ts). Returns the file's name.
 */
export function interrupt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const name = nextName(INTERRUPT_SUFFIX);
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, '');
  renameSync(tmp, join(dir, name));
  return name;
}

/** Leave, as the owner, a word about the agent's memory: `word` is what brain/owned.ts reads. Returns the file's name. */
export function leaveWord(dir: string, word: unknown): string {
  mkdirSync(dir, { recursive: true });
  const name = `.${nextName(MEMORY_SUFFIX)}`;
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(word));
  renameSync(tmp, join(dir, name));
  return name;
}

/** Leave, as the owner, a pairing code for the body: the service, the code, and until when it holds. Returns the file's name. */
export function leavePairing(dir: string, pairing: { service: string; code: string; until: number }): string {
  mkdirSync(dir, { recursive: true });
  const name = `.${nextName(PAIRING_SUFFIX)}`;
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(pairing));
  renameSync(tmp, join(dir, name));
  return name;
}

// A fifth thing: the owner's approval of one witness (species/offer.ts), which runs the commit of
// somebody else's pull request on this install. It is the one thing here the owner is asked for:
// no mutation and no offer of the agent's own waits for a word.
// Unlike a line and an interrupt it is not for the body, so it lies where the body does not read:
// a directory of its own under this one, whose name starts with a dot. An approval is an empty
// file named after the commit it is for, ending in `.approve`. The name says everything: which
// commit, and that it is an approval. Nothing typed as a line, and nothing that arrives through
// `inbox/`, becomes such a file, whatever it says; and an approval of one commit is none of another.

/** What the name of an approval ends with. */
export const APPROVAL_SUFFIX = '.approve';
/** The directory under the owner's that holds approvals. The body's reader skips it, as it skips every name with a dot in front. */
export const APPROVALS_DIR = '.approved';

const approvalFile = (dir: string, commit: string): string => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('an approval is for one commit, named in full');
  return join(dir, APPROVALS_DIR, `${commit}${APPROVAL_SUFFIX}`);
};

/** Say, as the owner, that exactly this commit may be run here and reported on. Returns the file's name. */
export function approve(dir: string, commit: string): string {
  const file = approvalFile(dir, commit);
  mkdirSync(join(dir, APPROVALS_DIR), { recursive: true });
  const tmp = join(dir, APPROVALS_DIR, `.${commit}.tmp`);
  writeFileSync(tmp, '');
  renameSync(tmp, file);
  return file;
}

/** Whether the owner approved exactly this commit, and the approval has not been used up. */
export function approved(dir: string, commit: string): boolean {
  return existsSync(approvalFile(dir, commit));
}

/** An approval is for one witness: it is taken away once the report is posted. */
export function useApproval(dir: string, commit: string): void {
  rmSync(approvalFile(dir, commit), { force: true });
}
