import type { MetricRegistry } from '../prometheus-client/metricRegistry.js';
import { Logging } from '../logger/logger.js';
import { PeriodicWorker } from './periodicWorker.js';
import { RetryError, simple } from '../utils/retry.js';
import { toError } from '../utils/errors.js';

type QueueTaskPayloadMap = Record<string, unknown>;

export type QueueTask<T = unknown> = {
  id: string;
  kind: string;
  payload: T;
  /**
   * Total number of attempts when greater than 0; 0 or omitted means one attempt without retry.
   * Must be a non-negative integer; enqueueTask throws a RangeError otherwise.
   */
  retries?: number;
};

export abstract class QueueWorker<
  Types extends QueueTaskPayloadMap,
> extends PeriodicWorker {
  private taskQueue: QueueTask<Types[keyof Types]>[] = [];
  private concurrency: number;
  private runningTasks: number = 0;
  private draining = false;

  protected handlers: {
    [K in keyof Types]: (payload: Types[K]) => Promise<void>;
  };

  constructor(
    name: string,
    appId: string,
    prom: MetricRegistry,
    logging: Logging,
    handlers: {
      [K in keyof Types]: (payload: Types[K]) => Promise<void>;
    },
    concurrency: number = 5,
    interval: number = 5,
  ) {
    super(name, appId, prom, logging, {}, interval);
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(
        'QueueWorker concurrency must be a positive finite integer',
      );
    }
    this.concurrency = concurrency;
    this.handlers = handlers;
  }

  protected prepare(): Promise<void> {
    this.logger.info('Worker initialized.');
    return Promise.resolve();
  }

  protected run(): Promise<void> {
    this.logger.debug('Getting tasks from queue', {
      length: this.taskQueue.length,
    });

    this.drain();
    return Promise.resolve();
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;

    try {
      while (
        this.runningTasks < this.concurrency &&
        this.taskQueue.length > 0
      ) {
        const task = this.taskQueue.shift();
        if (!task) continue;
        this.runningTasks++;

        const retries = task.retries;
        const action =
          retries && retries > 0
            ? this.dispatchWithRetry(task, retries)
            : this.dispatch(task);

        action
          .then(() => this.logger.debug('Task completed', { id: task.id }))
          .catch((error: unknown) => {
            const err = toError(error);
            this.logger.error('Task permanently failed', {
              id: task.id,
              error: err.message,
              ...(err instanceof RetryError
                ? { cause: err.lastError.message, attempts: err.attempts }
                : {}),
            });
          })
          .finally(() => {
            this.runningTasks--;
            this.drain();
          });
      }
    } finally {
      this.draining = false;
    }
  }

  public enqueueTask<K extends keyof Types>(
    task: QueueTask<Types[K]> & { kind: K },
  ) {
    if (
      task.retries !== undefined &&
      (!Number.isInteger(task.retries) || task.retries < 0)
    ) {
      throw new RangeError(
        `QueueTask retries must be a non-negative integer, got ${String(task.retries)}`,
      );
    }
    this.taskQueue.push(task);
    this.drain();
  }

  private async dispatchWithRetry<K extends keyof Types>(
    task: QueueTask<Types[K]> & { kind: K },
    retries: number,
  ): Promise<void> {
    const delay = 1000; // 1 second delay base
    await simple(() => this.dispatch(task), retries, delay);
  }

  private async dispatch<K extends keyof Types>(
    task: QueueTask<Types[K]> & { kind: K },
  ): Promise<void> {
    this.logger.debug('Dispatching task', { id: task.id, kind: task.kind });
    const handler = this.handlers[task.kind as keyof Types] as unknown;
    if (typeof handler !== 'function') {
      throw new Error(`No handler for task kind "${String(task.kind)}"`);
    }
    await this.handlers[task.kind as keyof Types](task.payload);
  }
}
