/**
 * Network errors after which the bridge does not answer at all: wrong IP address
 * (e.g. changed by DHCP), bridge without power or WiFi, local API switched off.
 * Other errors (HTTP status, ECONNRESET) come from a reachable bridge.
 */
export const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
]);

/**
 * Checks whether a request failed because the bridge could not be reached.
 *
 * @param error error of a request (axios error)
 * @returns true: no answer from the bridge
 */
export function isUnreachable(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { response, code } = error as { response?: unknown; code?: string };
  return !response && !!code && UNREACHABLE_CODES.has(code);
}
