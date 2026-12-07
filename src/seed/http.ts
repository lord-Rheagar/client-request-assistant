export type FetchFn = typeof fetch;

/** What the real ports need from the outside world. Tests replace both. */
export interface Http {
  fetch: FetchFn;
  sleep: (ms: number) => Promise<void>;
}

export const realHttp: Http = {
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- third-party JSON, read field by field
}

const MAX_TRIES = 5;

/**
 * One request. Waits and retries when a service answers 429 (rate limited).
 * Each try times out after `timeoutMs` (default 30 s); a caller's own signal (an overall deadline) also stops it.
 */
export async function request(h: Http, url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Reply> {
  for (let attempt = 1; ; attempt++) {
    init.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const res = await h.fetch(url, { ...init, signal });
    if (res.status === 429 && attempt < MAX_TRIES) {
      const wait = Number(res.headers.get("retry-after"));
      await h.sleep((Number.isFinite(wait) && wait > 0 ? wait : 2 * attempt) * 1000);
      continue;
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON: leave null */
    }
    return { status: res.status, body };
  }
}

/** A failure from a service, with enough detail to fix the cause. */
export class ServiceError extends Error {
  constructor(
    readonly service: string,
    message: string,
  ) {
    super(`${service}: ${message}`);
    this.name = "ServiceError";
  }
}
