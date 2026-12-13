import { expect } from 'chai';
import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import { exponentialDelay, retryAfter, sendWithRetry, type RetryPolicy } from './retry';

const error = (status?: number, code?: string, headers: Record<string, string> = {}): AxiosError =>
  ({ code, response: status ? { status, headers } : undefined }) as unknown as AxiosError;
const ok = { status: 200, data: 'ok' } as AxiosResponse;
const policy = (retries: number): RetryPolicy => ({
  retries,
  retryCondition: (e) => e.response?.status === 503,
  retryDelay: () => 1,
});

describe('retry', () => {
  it('repeats until the request succeeds', async () => {
    let calls = 0;
    const tokens: unknown[] = [];
    const res = await sendWithRetry(
      (req: AxiosRequestConfig) => {
        calls++;
        tokens.push(req.headers?.api_token);
        return calls < 3 ? Promise.reject(error(503)) : Promise.resolve(ok);
      },
      { url: 'x', headers: { api_token: 't0' } },
      policy(3),
      (attempt, _e, req) => {
        req.headers = { ...req.headers, api_token: `t${attempt}` };
      },
    );
    expect(res).to.equal(ok);
    expect(calls).to.equal(3);
    expect(tokens).to.deep.equal(['t0', 't1', 't2']);
  });

  it('stops after the maximum number of repetitions', async () => {
    let calls = 0;
    const send = (): Promise<AxiosResponse> => {
      calls++;
      return Promise.reject(error(503));
    };
    await expect(sendWithRetry(send, { url: 'x' }, policy(3))).to.be.rejected;
    expect(calls).to.equal(4);
  });

  it('does not repeat when the condition is false', async () => {
    let calls = 0;
    const send = (): Promise<AxiosResponse> => {
      calls++;
      return Promise.reject(error(406));
    };
    await expect(sendWithRetry(send, { url: 'x' }, policy(3))).to.be.rejected;
    expect(calls).to.equal(1);
  });

  it('keeps the timeout as limit for all attempts', async () => {
    let calls = 0;
    const send = (): Promise<AxiosResponse> => {
      calls++;
      return Promise.reject(error(503));
    };
    const slow: RetryPolicy = { ...policy(3), retryDelay: () => 1000 };
    await expect(sendWithRetry(send, { url: 'x', timeout: 500 }, slow)).to.be.rejected;
    expect(calls).to.equal(1);
  });

  it('honours Retry-After and doubles the delay', () => {
    expect(retryAfter(error(503, undefined, { 'retry-after': '1' }))).to.equal(1000);
    expect(retryAfter(error(503))).to.equal(0);
    const d = exponentialDelay(2);
    expect(d).to.be.at.least(400).and.at.most(480);
    expect(exponentialDelay(1, error(503, undefined, { 'retry-after': '2' }))).to.be.at.least(2000);
  });
});
