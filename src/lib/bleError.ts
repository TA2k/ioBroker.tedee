/**
 * Result codes the lock reports via BLE when it refuses a command. The bridge returns them
 * with HTTP 406 as { "error-code": n, "error-description": "NAME" } (documented in Bridge API 1.21).
 */
export const BLE_ERRORS: Record<number, string> = {
  1: 'invalid command parameters',
  2: 'refused, e.g. the lock is already in this position or the PIN already exists',
  3: 'lock is busy (e.g. moving), please try again',
  4: 'not found',
  5: 'lock or pull spring is not calibrated',
  6: 'lock was just unlocked by auto-unlock',
  7: 'no permission or lock time not set',
  8: 'function not configured, e.g. pull spring switched off in the Tedee app',
  9: 'lock is not mounted on the door',
  10: 'lock was just unlocked by another operation',
  11: 'memory of the lock is full',
  12: 'limit reached, e.g. maximum number of PINs',
  13: 'battery too low for an update',
};

/**
 * Returns a readable text for the error body of a 406 answer.
 *
 * @param data response body of the bridge
 * @returns readable reason, empty if the body has no usable information
 */
export function describeBleError(data: unknown): string {
  if (!data || typeof data !== 'object') {
    return '';
  }
  const body = data as { 'error-code'?: unknown; 'error-description'?: unknown };
  const code = body['error-code'];
  if (typeof code === 'number' && BLE_ERRORS[code]) {
    return BLE_ERRORS[code];
  }
  const description = body['error-description'];
  return typeof description === 'string' && description ? description : '';
}
