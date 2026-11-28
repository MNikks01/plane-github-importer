import { RemoteError } from './errors.js';

export interface ReadRetryOptions { retries: number; baseMs: number; random?: () => number }

const READ = /^(get|list|find)/;

/**
 * Retries idempotent reads (get*, list*, find*) on transient errors with full-jitter backoff.
 * Writes are never retried here: a write whose response was lost must go through the importer's
 * pending-row recovery, or a blind re-send could create a duplicate.
 */
export function withReadRetries<T extends object>(client: T, opts: ReadRetryOptions): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string' || !READ.test(prop)) return value;
      return async (...args: unknown[]) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await value.apply(target, args);
          } catch (err) {
            if (!(err instanceof RemoteError && err.retryable) || attempt >= opts.retries) throw err;
            await new Promise((r) => setTimeout(r, Math.floor((opts.random ?? Math.random)() * opts.baseMs * 2 ** attempt)));
          }
        }
      };
    },
  });
}
