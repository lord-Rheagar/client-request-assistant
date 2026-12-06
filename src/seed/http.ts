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

/** One request. Waits and retries when a service answers 429 (rate limited). */
export async function request(h: Http, url: string, init: RequestInit = {}): Promise<Reply> {
  for (let attempt = 1; ; attempt++) {
    const res = await h.fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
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
