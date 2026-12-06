import { chmodSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// What the owner answered when a kit was set up (`./one setup`, keeper/kit-setup.ts), and where a
// kit keeps what is its own and nobody else's to read: a sign-in of a program it brings, say.
//
// Both lie among the owner's sign-ins, under `<auth>/kits/<kit>/`, and not in the agent's
// workspace: a command of the agent's is not told where that directory is, and what a key is never
// reaches a request. The one path said is to a kit's own answers, for the programs that kit brings (body/main.ts). The setup writes the answers; the body reads them for the kit that asks (body/kit-core.ts).
//
//   <auth>/kits/<kit>/settings.json   what was answered, by the names the kit's setup gave its questions
//   <auth>/kits/<kit>/profile/        the kit's own, for whatever it or its program keeps

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const dirOf = (auth: string, kit: string): string => {
  if (!NAME.test(kit)) throw new Error(`${kit} is not a kit's name`);
  return join(auth, 'kits', kit);
};
export const kitSettingsFile = (auth: string, kit: string): string => join(dirOf(auth, kit), 'settings.json');
export const kitProfile = (auth: string, kit: string): string => join(dirOf(auth, kit), 'profile');

/** What was answered for a kit: text by name. Nothing for a kit never set up, or a file that is not of that form. */
export function readKitSettings(auth: string | undefined, kit: string): Record<string, string> {
  if (auth === undefined || auth === '') return {};
  try {
    const value: unknown = JSON.parse(readFileSync(kitSettingsFile(auth, kit), 'utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

/** Written whole or not at all, and never readable by anyone else for a moment. */
export function writeKitSettings(auth: string, kit: string, values: Record<string, string>): void {
  const file = kitSettingsFile(auth, kit);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * Says to a running body that what its kits are to be read with has changed: it reads them anew
 * before its next turn when the record of what was taken is newer than its last reading (body/main.ts).
 */
export function kitsTouched(kitsDir: string): void {
  try { const now = new Date(); utimesSync(join(kitsDir, '.installed.json'), now, now); } catch { /* no kit was ever taken here: nothing reads them */ }
}
