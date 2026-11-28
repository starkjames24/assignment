/**
 * Token bucket enforcing the outbound rate cap (DESIGN §6.3). The design
 * caps at 80 req/s against a 100 req/s contractual limit; this class
 * enforces whatever cap it is constructed with, and the demo passes a
 * small one so the wait is visible and measurable. Every attempt —
 * first tries and retries alike — must take a token (acquire()).
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(private readonly ratePerSecond: number) {
    if (!(ratePerSecond > 0)) throw new Error("rate must be positive");
    this.tokens = ratePerSecond; // burst = one second's worth
    this.lastRefillMs = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefillMs) / 1000;
    this.tokens = Math.min(
      this.ratePerSecond,
      this.tokens + elapsedSec * this.ratePerSecond,
    );
    this.lastRefillMs = now;
  }

  async acquire(): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const deficit = 1 - this.tokens;
      const waitMs = Math.max(1, Math.ceil((deficit / this.ratePerSecond) * 1000));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
