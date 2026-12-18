// ---------------------------------------------------------------- rate limiter
//
// App-wide token bucket, shared by every MCP request (module scope survives
// across the stateless per-request server instances). Callers await acquire()
// before each upstream hit; it serialises them, enforces a minimum gap, and
// refills tokens over time. Waiting longer than maxWaitMs fails fast so an MCP
// call never hangs.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class RateLimiter {
  constructor({ name, capacity, refillPerSec, minGapMs, maxWaitMs }) {
    Object.assign(this, { name, capacity, refillPerSec, minGapMs, maxWaitMs });
    this.tokens = capacity;
    this.lastRefill = Date.now();
    this.nextAllowedAt = 0;
    this.queue = Promise.resolve();
  }

  #refill() {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.lastRefill) / 1000) * this.refillPerSec);
    this.lastRefill = now;
  }

  acquire() {
    const enqueuedAt = Date.now();
    const run = async () => {
      this.#refill();
      let waitMs = Math.max(0, this.nextAllowedAt - Date.now());
      if (this.tokens < 1) {
        waitMs = Math.max(waitMs, ((1 - this.tokens) / this.refillPerSec) * 1000);
      }
      if (Date.now() + waitMs - enqueuedAt > this.maxWaitMs) {
        throw new Error(`${this.name} request budget exhausted; try again in a minute`);
      }
      if (waitMs > 0) await sleep(waitMs);
      this.#refill();
      this.tokens -= 1;
      this.nextAllowedAt = Date.now() + this.minGapMs;
    };
    const turn = this.queue.then(run, run);
    this.queue = turn.catch(() => {});
    return turn;
  }
}
