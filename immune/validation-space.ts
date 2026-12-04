import { statfsSync } from 'node:fs';

// One full run sampled 8,071,720,960 scratch bytes. Allow headroom; this is
// an admission check, not a reservation or an estimate of worst-case usage.
export function validationMinimum(configured: string | undefined): bigint {
  if (configured !== undefined && !/^[1-9][0-9]*$/.test(configured)) {
    throw new Error('TENERAL_VALIDATION_MIN_BYTES must be a positive decimal byte count');
  }
  return configured === undefined ? 20_000_000_000n : BigInt(configured);
}

export function requireValidationSpace(available: bigint, configured: string | undefined): void {
  const minimum = validationMinimum(configured);
  if (available < minimum) throw new Error(`validation requires ${minimum} free bytes; ${available} available`);
}

export function checkValidationSpace(parent: string, configured = process.env.TENERAL_VALIDATION_MIN_BYTES): void {
  const { bavail, bsize } = statfsSync(parent, { bigint: true });
  requireValidationSpace(bavail * bsize, configured);
}
