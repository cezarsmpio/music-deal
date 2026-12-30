export class TaskQueue {
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(public readonly concurrency: number) {
    if (concurrency < 1) {
      throw new RangeError("Concurrency must be at least 1");
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.concurrency) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.running++;
        resolve();
      });
    });
  }

  private release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

export function isPermanentMediaError(error: unknown): boolean {
  return error instanceof Error &&
    /video unavailable|video is private|private video|requires premium|subscriber_only/i
      .test(error.message);
}

export async function processWithConcurrency<T>(
  items: T[],
  concurrencyOrQueue: number | TaskQueue,
  processItem: (item: T) => Promise<void>,
): Promise<void> {
  const queue = typeof concurrencyOrQueue === "number"
    ? new TaskQueue(concurrencyOrQueue)
    : concurrencyOrQueue;
  let stopScheduling = false;

  const results = await Promise.allSettled(
    items.map((item) =>
      queue.run(async () => {
        if (stopScheduling) return;
        try {
          await processItem(item);
        } catch (error) {
          if (isPermanentMediaError(error)) return;
          stopScheduling = true;
          throw error;
        }
      })
    ),
  );

  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      "One or more song transfers failed",
    );
  }
}
