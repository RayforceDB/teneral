import { createHash } from 'node:crypto';

// Equality tokens, not encryption: predictable IDs can still be guessed. Hash
// UTF-16 code units so even distinct malformed strings remain distinct inputs.
export const waitKey = (value: string): string => createHash('sha256').update(value, 'utf16le').digest('hex');
