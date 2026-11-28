/** Errors that map to HTTP responses. */
export class AppError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly code: string, readonly details?: unknown) {
    super(message);
    this.name = 'AppError';
  }
}
export const notFound = (what: string) => new AppError(`${what} not found`, 404, 'not_found');
export const conflict = (msg: string, details?: unknown) => new AppError(msg, 409, 'conflict', details);

/** A job failure that retrying will not fix (bad token, missing repo or project). */
export class TerminalError extends Error {
  constructor(message: string, readonly code = 'terminal') {
    super(message);
    this.name = 'TerminalError';
  }
}

/** The worker lost its lease; another worker owns the job now. Stop without touching job state. */
export class LeaseLostError extends Error {
  constructor(jobId: number) {
    super(`lease lost for job ${jobId}`);
    this.name = 'LeaseLostError';
  }
}

/** Error from GitHub or Plane (or their sandboxes). `retryable` drives the job retry policy. */
export class RemoteError extends Error {
  constructor(message: string, readonly api: 'github' | 'plane', readonly status: number, readonly op: string, readonly body?: unknown) {
    super(message);
    this.name = 'RemoteError';
  }
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
  /** Auth and permission problems stop the import; other 4xx only fail the one item. */
  get fatal(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

/** Rate limited until `resetAt` (epoch ms). The job is deferred, not failed, and keeps its attempt budget. */
export class RateLimitedError extends Error {
  constructor(readonly api: 'github' | 'plane', readonly resetAt: number, readonly reason: string) {
    super(`${api} rate limited (${reason}) until ${new Date(resetAt).toISOString()}`);
    this.name = 'RateLimitedError';
  }
}
