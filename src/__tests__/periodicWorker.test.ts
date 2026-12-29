import test from 'node:test';
import assert from 'node:assert/strict';

import { PeriodicWorker } from '../app/periodicWorker.js';
import { Logging } from '../logger/logger.js';
import { PromClient } from '../prometheus-client/client.js';
import { MetricRegistry } from '../prometheus-client/metricRegistry.js';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

class TestPeriodicWorker extends PeriodicWorker {
  public prepareCount = 0;
  public runCount = 0;
  public preparation: Promise<void> = Promise.resolve();
  public runResult: () => Promise<void> = () => Promise.resolve();

  constructor(
    interval: number,
    prom = new MetricRegistry('test', new PromClient()),
    logging = new Logging('error'),
  ) {
    super('periodic-worker', 'app-1', prom, logging, {}, interval);
  }

  protected prepare(): Promise<void> {
    this.prepareCount++;
    return this.preparation;
  }

  protected run(): Promise<void> {
    this.runCount++;
    return this.runResult();
  }
}

void test('PeriodicWorker rejects invalid intervals at construction', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const interval of [0, -1, NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
    assert.throws(
      () => new TestPeriodicWorker(interval),
      /interval must be a positive finite number/,
    );
  }
});

void test('repeated starts share preparation and schedule only one cycle', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const worker = new TestPeriodicWorker(1);
  const preparation = deferred();
  worker.preparation = preparation.promise;

  const first = worker.start();
  const second = worker.start();
  assert.strictEqual(second, first);
  await Promise.resolve();
  assert.equal(worker.prepareCount, 1);

  preparation.resolve();
  await Promise.all([first, second]);
  await worker.start();
  assert.equal(worker.prepareCount, 1);

  t.mock.timers.tick(1000);
  assert.equal(worker.runCount, 1);
  worker.stop();
  t.mock.timers.tick(3000);
  assert.equal(worker.runCount, 1);
});

void test('stop cancels pending preparation and restart schedules one cycle', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const worker = new TestPeriodicWorker(1);
  const preparation = deferred();
  worker.preparation = preparation.promise;

  const first = worker.start();
  await Promise.resolve();
  worker.stop();
  worker.preparation = Promise.resolve();
  await worker.start();
  preparation.resolve();
  await first;

  assert.equal(worker.prepareCount, 2);
  t.mock.timers.tick(1000);
  assert.equal(worker.runCount, 1);

  worker.stop();
  worker.stop();
  t.mock.timers.tick(2000);
  assert.equal(worker.runCount, 1);

  await worker.start();
  t.mock.timers.tick(1000);
  assert.equal(worker.runCount, 2);
  assert.equal(worker.prepareCount, 3);
  worker.stop();
});

void test('failed run() reports its error message and a later success restores status', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const worker = new TestPeriodicWorker(1);
  const statuses: unknown[] = [];
  worker.onStatusChange((status) => statuses.push(status));
  worker.runResult = () => Promise.reject(new Error('boom'));

  await worker.start();
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(statuses, [{ ready: false, error: 'boom' }]);

  worker.runResult = () => Promise.resolve();
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(statuses, [
    { ready: false, error: 'boom' },
    { ready: true, error: '' },
  ]);
  worker.stop();
});

void test('worker_status gauge is 0 after a failed cycle and 1 after a successful one', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const client = new PromClient();
  const prom = new MetricRegistry('test', client);
  const statusUpdates: { value: number; labels: Record<string, string> }[] = [];
  const updateMetric = client.updateMetric.bind(client);
  t.mock.method(
    client,
    'updateMetric',
    (name: string, value: number, labels: Record<string, string>) => {
      if (name === 'test_worker_status') {
        statusUpdates.push({ value, labels });
      }
      updateMetric(name, value, labels);
    },
  );

  const worker = new TestPeriodicWorker(1, prom);
  worker.runResult = () => Promise.reject(new Error('boom'));
  await worker.start();
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const labels = { worker: 'periodic-worker', app_id: 'app-1' };
  assert.deepEqual(statusUpdates, [{ value: 0, labels }]);

  worker.runResult = () => Promise.resolve();
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(statusUpdates, [
    { value: 0, labels },
    { value: 1, labels },
  ]);
  worker.stop();
});

void test('duration metric failure is logged without rejecting the cycle', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const client = new PromClient();
  const prom = new MetricRegistry('test', client);
  const logging = new Logging('error');
  t.mock.method(logging, 'clone', () => logging);
  const errors: { message: string; meta: Record<string, unknown> }[] = [];
  t.mock.method(
    logging,
    'error',
    (message: string, meta: Record<string, unknown>) => {
      errors.push({ message, meta });
    },
  );
  const updateMetric = client.updateMetric.bind(client);
  t.mock.method(
    client,
    'updateMetric',
    (name: string, value: number, labels: Record<string, string>) => {
      if (name === 'test_worker_cycle_duration_seconds') {
        throw new Error('metric unavailable');
      }
      updateMetric(name, value, labels);
    },
  );

  const worker = new TestPeriodicWorker(1, prom, logging);
  const statuses: unknown[] = [];
  worker.onStatusChange((status) => statuses.push(status));
  await worker.start();
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(worker.runCount, 1);
  assert.deepEqual(statuses, [{ ready: true, error: '' }]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, 'Failed to update cycle duration metric');
  assert.equal(errors[0]?.meta.errorMessage, 'metric unavailable');

  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(worker.runCount, 2);
  worker.stop();
});

void test('client shutdown leaves periodic cycles handled', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const client = new PromClient();
  const logging = new Logging('error');
  t.mock.method(logging, 'clone', () => logging);
  const errors: string[] = [];
  t.mock.method(logging, 'error', (message: string) => errors.push(message));

  const worker = new TestPeriodicWorker(
    1,
    new MetricRegistry('test', client),
    logging,
  );
  await worker.start();
  await client.shutdown();

  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(worker.runCount, 1);
  assert.deepEqual(errors, [
    'Failed to update worker status metric',
    'Failed to update cycle duration metric',
  ]);

  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(worker.runCount, 2);
  worker.stop();
});
