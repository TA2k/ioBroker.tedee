interface QueueJob {
  /** starts the request */
  fn: () => Promise<unknown>;
  /** resolves the caller's promise */
  resolve: (value: unknown) => void;
  /** rejects the caller's promise */
  reject: (reason: unknown) => void;
}

/**
 * Runs requests to the Tedee Bridge strictly one after another.
 *
 * The bridge serves one request at a time and answers further connections with
 * "503 Service Unavailable" (Bridge API 1.19: "do not open several connections in parallel").
 * Commands of the user (lock, unlock, pull) are put in front of background requests
 * (polling, PIN lists), so they never wait behind a long PIN list.
 */
export class RequestQueue {
  private readonly high: QueueJob[] = [];
  private readonly normal: QueueJob[] = [];
  private running = false;

  /**
   * Adds a request to the queue.
   *
   * @param fn starts the request
   * @param priority true: run before all waiting background requests
   * @returns result of fn
   */
  run<T>(fn: () => Promise<T>, priority?: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: QueueJob = { fn, resolve: (value) => resolve(value as T), reject };
      (priority ? this.high : this.normal).push(job);
      this.next();
    });
  }

  /**
   * Starts the next waiting request if none is running.
   */
  private next(): void {
    if (this.running) {
      return;
    }
    const job = this.high.shift() || this.normal.shift();
    if (!job) {
      return;
    }
    this.running = true;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        this.running = false;
        this.next();
      });
  }

  /**
   * Number of waiting (not yet started) requests.
   *
   * @returns waiting requests
   */
  get size(): number {
    return this.high.length + this.normal.length;
  }
}
