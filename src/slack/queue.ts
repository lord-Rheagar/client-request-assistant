/**
 * Runs jobs one at a time per key (a Slack thread), and different keys side by side.
 * The Slack handler acknowledges first and then puts the work here, so slow work (the model
 * call in phase 4) never sits inside Slack's 3-second window. Events are stored before they
 * are queued, so a restart can re-queue what did not finish.
 */
export class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();
  private active = 0;

  constructor(private onError: (key: string, err: unknown) => void = () => {}) {}

  enqueue(key: string, job: () => Promise<void>): Promise<void> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    this.active++;
    const next = prev
      .then(job)
      .catch((err) => this.onError(key, err))
      .finally(() => {
        this.active--;
        if (this.tails.get(key) === next) this.tails.delete(key);
      });
    this.tails.set(key, next);
    return next;
  }

  /** Resolves when everything queued so far has finished. */
  async idle(): Promise<void> {
    while (this.active > 0) await Promise.all([...this.tails.values()]);
  }
}
