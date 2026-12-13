import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import { setTimeout as wait } from 'node:timers/promises';

/** When and how often a failed request to the bridge is repeated */
export interface RetryPolicy {
  /** maximum number of repetitions */
  retries: number;
  /** true: repeat after this error */
  retryCondition: (error: AxiosError) => boolean;
  /** wait time before the repetition, attempt counts from 1 */
  retryDelay: (attempt: number, error: AxiosError) => number;
}

/**
 * Wait time requested by the bridge with the Retry-After header (seconds or HTTP date).
 *
 * @param error failed request
 * @returns milliseconds, 0 without header
 */
export function retryAfter(error: AxiosError | undefined): number {
  const header: unknown = error?.response?.headers?.['retry-after'];
  if ((typeof header !== 'string' && typeof header !== 'number') || header === '') {
    return 0;
  }
  let ms = (Number(header) || 0) * 1000;
  if (ms === 0) {
    ms = (new Date(String(header)).valueOf() || 0) - Date.now();
  }
  return Math.max(0, ms);
}

/**
 * Doubling wait time with 0-20 % jitter: 200, 400, 800 ms ..., at least Retry-After.
 *
 * @param attempt repetition, counts from 1
 * @param error failed request
 * @returns milliseconds
 */
export function exponentialDelay(attempt: number, error?: AxiosError): number {
  const delay = Math.max(2 ** attempt * 100, retryAfter(error));
  return delay + delay * 0.2 * Math.random();
}

/**
 * Sends a request and repeats it according to the policy. The timeout of the request is the limit
 * for all attempts together, so a repeated request never waits longer than a single one.
 *
 * @param send sends one attempt with the given request
 * @param request request, its timeout is shortened for repetitions
 * @param policy when and how often to repeat
 * @param onRetry called before each repetition, may change the request (e.g. a new token)
 * @returns response of the first successful attempt
 */
export async function sendWithRetry(
  send: (request: AxiosRequestConfig) => Promise<AxiosResponse>,
  request: AxiosRequestConfig,
  policy: RetryPolicy,
  onRetry?: (attempt: number, error: AxiosError, request: AxiosRequestConfig) => void,
): Promise<AxiosResponse> {
  const start = Date.now();
  const current = { ...request };
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(current);
    } catch (e) {
      const error = e as AxiosError;
      if (attempt > policy.retries || !policy.retryCondition(error)) {
        throw error;
      }
      const delay = policy.retryDelay(attempt, error);
      if (request.timeout) {
        const remaining = request.timeout - (Date.now() - start) - delay;
        if (remaining <= 0) {
          throw error;
        }
        current.timeout = remaining;
      }
      onRetry?.(attempt, error, current);
      await wait(delay);
    }
  }
}
