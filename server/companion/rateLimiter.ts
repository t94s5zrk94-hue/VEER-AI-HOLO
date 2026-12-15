import { hashRateLimitKey } from './crypto.ts';
import type {
  CompanionStore,
  RateLimitPolicy,
  RateLimitResult,
  RateLimitScope,
} from './types.ts';

export type { RateLimitPolicy, RateLimitResult, RateLimitScope };

export interface DistributedRateLimiterOptions {
  store: CompanionStore;
  scope: RateLimitScope;
  maxAttempts: number;
  windowMs: number;
  keySecret: string;
  nowFn?: () => number;
}

/**
 * Durable, distributed sliding-window rate limiter backed by CompanionStore
 * (Firestore in production). Uses cryptographically keyed HMAC document IDs
 * so raw IP addresses or sensitive identifiers are never persisted, and atomic
 * compare-and-swap writes so concurrent requests across independent instances
 * cannot bypass configured limits.
 */
export class DistributedRateLimiter {
  public readonly scope: RateLimitScope;
  public readonly maxAttempts: number;
  public readonly windowMs: number;

  private readonly store: CompanionStore;
  private readonly keySecret: string;
  private readonly nowFn: () => number;

  constructor(options: DistributedRateLimiterOptions) {
    if (!options.store) {
      throw new Error('DistributedRateLimiter requires a persistent CompanionStore.');
    }
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new Error('DistributedRateLimiter maxAttempts must be a positive integer.');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs < 1000) {
      throw new Error('DistributedRateLimiter windowMs must be at least 1000ms.');
    }

    this.store = options.store;
    this.scope = options.scope;
    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowMs;
    this.keySecret = options.keySecret;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public deriveKeyHash(identifier: string): string {
    return hashRateLimitKey(this.scope, identifier, this.keySecret);
  }

  /**
   * Atomically checks the sliding window and records the current attempt in a
   * single compare-and-swap operation. Fails closed on storage errors.
   */
  public async consume(identifier: string, nowMs = this.nowFn()): Promise<RateLimitResult> {
    const keyHash = this.deriveKeyHash(identifier);
    return this.store.consumeRateLimitAtomically({
      keyHash,
      scope: this.scope,
      maxAttempts: this.maxAttempts,
      windowMs: this.windowMs,
      nowMs,
    });
  }

  /**
   * Read-only sliding-window check against durable storage. Fails closed on storage errors.
   */
  public async check(identifier: string, nowMs = this.nowFn()): Promise<RateLimitResult> {
    const keyHash = this.deriveKeyHash(identifier);
    return this.store.getRateLimitState(
      keyHash,
      this.scope,
      this.maxAttempts,
      this.windowMs,
      nowMs,
    );
  }

  /**
   * Resets a rate-limit bucket (e.g. after successful owner authentication).
   */
  public async reset(identifier: string): Promise<void> {
    const keyHash = this.deriveKeyHash(identifier);
    await this.store.resetRateLimit(keyHash);
  }
}
