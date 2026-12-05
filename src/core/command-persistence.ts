const MAX_PENDING_WRITES = 1024;

/** Owns writes from one command's synchronous callbacks until the command settles. */
export class CommandPersistence {
  private tail = Promise.resolve();
  private pending = 0;
  private closed = false;
  private failed = false;
  private failure: unknown;

  enqueue(write: () => Promise<void>): void {
    if (this.closed || this.failed) return;
    if (this.pending >= MAX_PENDING_WRITES) {
      this.fail(new Error("Too many pending command persistence writes."));
      return;
    }
    this.pending += 1;
    this.tail = this.tail.then(async () => {
      try {
        await write();
      } catch (error) {
        this.fail(error);
      } finally {
        this.pending -= 1;
      }
    });
  }

  async drain(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.tail;
    if (this.failed) throw this.failure;
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failure = error;
    this.failed = true;
  }
}
