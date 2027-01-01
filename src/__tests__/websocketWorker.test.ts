import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';

import { Logging } from '../logger/logger.js';
import { PromClient } from '../prometheus-client/client.js';
import { MetricRegistry } from '../prometheus-client/metricRegistry.js';
import { WebSocketWorker } from '../app/websocketWorker.js';
import type { WebSocketMessage } from '../http/server.js';

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

const createDeferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
};

class TestWebSocketWorker extends WebSocketWorker {
  public processedKinds: string[] = [];
  public firstStarted = createDeferred();
  public secondFinished = createDeferred();
  private deferred?: Deferred;

  constructor() {
    super(
      'ws-worker',
      'app-1',
      new MetricRegistry('test', new PromClient()),
      new Logging('error'),
      {},
      'ws://localhost',
    );
  }

  protected prepare(): Promise<void> {
    return Promise.resolve();
  }

  protected async process(message: WebSocketMessage): Promise<void> {
    this.processedKinds.push(message.kind);
    if (message.kind === 'first') {
      this.deferred = createDeferred();
      this.firstStarted.resolve();
      await this.deferred.promise;
    } else if (message.kind === 'second') {
      this.secondFinished.resolve();
    }
  }

  public enqueueForTest(message: WebSocketMessage): void {
    this.enqueueParsedMessage(message);
  }

  public getLoggerForTest(): Logging {
    return this.logger;
  }

  public releaseFirstMessage(): void {
    this.deferred?.resolve();
  }
}

class FakeSocket extends EventEmitter {
  public pingCount = 0;
  public terminateCount = 0;
  public respondToPing = true;

  public ping(): void {
    this.pingCount++;
    if (this.respondToPing) {
      this.emit('pong');
    }
  }

  public close(): void {
    this.emit('close');
  }

  public terminate(): void {
    this.terminateCount++;
    this.emit('close');
  }
}

class SocketTestWorker extends TestWebSocketWorker {
  public sockets: FakeSocket[] = [];

  protected createWebSocket(): WebSocket {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket as unknown as WebSocket;
  }
}

class ThrowingSocketWorker extends SocketTestWorker {
  public failuresRemaining = 0;
  public attempts = 0;

  protected createWebSocket(): WebSocket {
    this.attempts++;
    if (this.failuresRemaining > 0) {
      this.failuresRemaining--;
      throw new Error('socket construction failed');
    }
    return super.createWebSocket();
  }
}

class PreparingSocketWorker extends SocketTestWorker {
  public preparation = createDeferred();

  protected prepare(): Promise<void> {
    return this.preparation.promise;
  }
}

void test('socket messages parse supported raw data formats', async (t) => {
  const message = JSON.stringify({ kind: 'received', data: { id: 1 } });
  const bytes = Buffer.from(message);
  const cases = [
    { name: 'string', data: message },
    { name: 'Buffer', data: bytes },
    { name: 'Buffer[]', data: [bytes.subarray(0, 10), bytes.subarray(10)] },
    { name: 'ArrayBuffer', data: Uint8Array.from(bytes).buffer },
  ];

  for (const { name, data } of cases) {
    await t.test(name, async () => {
      const worker = new SocketTestWorker();
      await worker.start();
      worker.sockets[0]!.emit('message', data);

      assert.deepEqual(worker.processedKinds, ['received']);
      worker.stop();
    });
  }
});

void test('socket messages reject invalid JSON or missing required fields', async (t) => {
  const cases = [
    { name: 'invalid JSON', data: '{' },
    { name: 'null', data: 'null' },
    { name: 'array', data: '[]' },
    { name: 'string', data: '"hello"' },
    { name: 'missing kind', data: '{"data":1}' },
    { name: 'non-string kind', data: '{"kind":1,"data":1}' },
    { name: 'missing data', data: '{"kind":"received"}' },
  ];

  for (const { name, data } of cases) {
    await t.test(name, async (t) => {
      const worker = new SocketTestWorker();
      const errors: string[] = [];
      t.mock.method(worker.getLoggerForTest(), 'error', (message: string) => {
        errors.push(message);
      });
      await worker.start();
      worker.sockets[0]!.emit('message', data);

      assert.deepEqual(worker.processedKinds, []);
      assert.deepEqual(errors, ['WS: Received an invalid message']);
      worker.stop();
    });
  }
});

void test('WebSocketWorker processes the queued latest message after unlock', async () => {
  const worker = new TestWebSocketWorker();

  worker.enqueueForTest({ kind: 'first', data: { id: 1 } });
  await worker.firstStarted.promise;
  worker.enqueueForTest({ kind: 'second', data: { id: 2 } });

  worker.releaseFirstMessage();
  await worker.secondFinished.promise;

  assert.deepEqual(worker.processedKinds, ['first', 'second']);
});

void test('WebSocketWorker continues after a successful process has a status failure', async (t) => {
  const worker = new TestWebSocketWorker();
  const statuses: { ready: boolean; error: string }[] = [];
  const errors: { message: string; errorMessage: string }[] = [];
  worker.onStatusChange((status) => {
    statuses.push({ ...status });
    if (statuses.length === 1) {
      throw new Error('status callback failed');
    }
  });
  t.mock.method(
    worker.getLoggerForTest(),
    'error',
    (message: string, details: { errorMessage: string }) => {
      errors.push({ message, errorMessage: details.errorMessage });
    },
  );

  worker.enqueueForTest({ kind: 'first', data: { id: 1 } });
  await worker.firstStarted.promise;
  worker.enqueueForTest({ kind: 'second', data: { id: 2 } });
  worker.releaseFirstMessage();
  await worker.secondFinished.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(worker.processedKinds, ['first', 'second']);
  assert.deepEqual(statuses, [
    { ready: true, error: '' },
    { ready: true, error: '' },
  ]);
  assert.deepEqual(errors, [
    {
      message: 'Failed to update worker status',
      errorMessage: 'status callback failed',
    },
  ]);
});

class RejectingWebSocketWorker extends TestWebSocketWorker {
  public failStarted = createDeferred();
  public laterFinished = createDeferred();
  private rejectFailure?: (error: Error) => void;

  protected async process(message: WebSocketMessage): Promise<void> {
    this.processedKinds.push(message.kind);
    if (message.kind === 'fail') {
      await new Promise<void>((_resolve, reject) => {
        this.rejectFailure = reject;
        this.failStarted.resolve();
      });
    } else if (message.kind === 'later') {
      this.laterFinished.resolve();
    }
  }

  public rejectFailingMessage(error: Error): void {
    this.rejectFailure?.(error);
  }
}

void test('WebSocketWorker records a process() rejection and still processes the queued message', async (t) => {
  const worker = new RejectingWebSocketWorker();
  const statuses: { ready: boolean; error: string }[] = [];
  worker.onStatusChange((status) => statuses.push({ ...status }));
  const errors: { message: string; error: string }[] = [];
  t.mock.method(
    worker.getLoggerForTest(),
    'error',
    (message: string, details: { error: string }) => {
      errors.push({ message, error: details.error });
    },
  );

  worker.enqueueForTest({ kind: 'fail', data: { id: 1 } });
  await worker.failStarted.promise;
  worker.enqueueForTest({ kind: 'later', data: { id: 2 } });
  assert.deepEqual(worker.processedKinds, ['fail']);

  worker.rejectFailingMessage(new Error('handler exploded'));
  await worker.laterFinished.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(worker.processedKinds, ['fail', 'later']);
  assert.deepEqual(errors, [
    { message: 'got error from process()', error: 'handler exploded' },
  ]);
  assert.deepEqual(statuses, [
    { ready: false, error: 'handler exploded' },
    { ready: true, error: '' },
  ]);
});

void test('WebSocketWorker continues after a rejected process has a status failure', async (t) => {
  const worker = new RejectingWebSocketWorker();
  const statuses: { ready: boolean; error: string }[] = [];
  const errors: { message: string; errorMessage: string | undefined }[] = [];
  worker.onStatusChange((status) => {
    statuses.push({ ...status });
    if (statuses.length === 1) {
      throw new Error('status callback failed');
    }
  });
  t.mock.method(
    worker.getLoggerForTest(),
    'error',
    (message: string, details: { errorMessage?: string }) => {
      errors.push({ message, errorMessage: details.errorMessage });
    },
  );

  worker.enqueueForTest({ kind: 'fail', data: { id: 1 } });
  await worker.failStarted.promise;
  worker.enqueueForTest({ kind: 'later', data: { id: 2 } });
  worker.rejectFailingMessage(new Error('handler exploded'));
  await worker.laterFinished.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(worker.processedKinds, ['fail', 'later']);
  assert.deepEqual(statuses, [
    { ready: false, error: 'handler exploded' },
    { ready: true, error: '' },
  ]);
  assert.deepEqual(errors, [
    { message: 'got error from process()', errorMessage: undefined },
    {
      message: 'Failed to update worker status',
      errorMessage: 'status callback failed',
    },
  ]);
});

void test('stop on an open socket clears heartbeat and never reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const worker = new SocketTestWorker();
  await worker.start();
  const socket = worker.sockets[0]!;
  socket.emit('open');

  t.mock.timers.tick(29999);
  assert.equal(socket.pingCount, 0);
  t.mock.timers.tick(1);
  assert.equal(socket.pingCount, 1);

  worker.stop();
  worker.stop();
  socket.emit('error', new Error('late error'));
  socket.emit('close');
  t.mock.timers.tick(60000);

  assert.equal(socket.terminateCount, 1);
  assert.equal(socket.pingCount, 1);
  assert.equal(worker.sockets.length, 1);
});

void test('stop during reconnect backoff cancels the pending connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const worker = new SocketTestWorker();
  await worker.start();
  worker.sockets[0]!.emit('close');

  worker.stop();
  t.mock.timers.tick(60000);

  assert.equal(worker.sockets.length, 1);
  assert.equal(worker.sockets[0]!.terminateCount, 1);
});

void test('missing pong terminates the socket and reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const worker = new SocketTestWorker();
  await worker.start();
  const socket = worker.sockets[0]!;
  socket.respondToPing = false;
  socket.emit('open');

  t.mock.timers.tick(30000);
  assert.equal(socket.pingCount, 1);
  assert.equal(socket.terminateCount, 0);

  t.mock.timers.tick(29999);
  assert.equal(socket.terminateCount, 0);
  t.mock.timers.tick(1);
  assert.equal(socket.terminateCount, 1);
  assert.equal(socket.pingCount, 1);

  t.mock.timers.tick(999);
  assert.equal(worker.sockets.length, 1);
  t.mock.timers.tick(1);
  assert.equal(worker.sockets.length, 2);

  worker.stop();
});

void test('stop while preparing prevents the initial connection', async () => {
  const worker = new PreparingSocketWorker();
  const starting = worker.start();

  worker.stop();
  worker.preparation.resolve();
  await starting;
  await worker.start();

  assert.equal(worker.sockets.length, 0);
});

void test('unexpected closes reconnect with bounded exponential backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const worker = new SocketTestWorker();
  await worker.start();

  const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const delay of delays) {
    worker.sockets.at(-1)!.emit('close');
    const count = worker.sockets.length;
    t.mock.timers.tick(delay - 1);
    assert.equal(worker.sockets.length, count);
    t.mock.timers.tick(1);
    assert.equal(worker.sockets.length, count + 1);
  }

  worker.stop();
});

void test('socket construction failures keep reconnecting with bounded backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const worker = new ThrowingSocketWorker();
  const errors: Error[] = [];
  t.mock.method(
    worker.getLoggerForTest(),
    'error',
    (message: string, details: { errorMessage: Error }) => {
      assert.equal(message, 'WS: got error');
      errors.push(details.errorMessage);
    },
  );
  worker.failuresRemaining = 1;
  await worker.start();
  assert.equal(worker.sockets.length, 0);
  t.mock.timers.tick(999);
  assert.equal(worker.attempts, 1);
  t.mock.timers.tick(1);
  assert.equal(worker.sockets.length, 1);
  worker.sockets[0]!.emit('open');

  worker.failuresRemaining = 8;
  worker.sockets[0]!.emit('close');

  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]) {
    const attempts: number = worker.attempts;
    t.mock.timers.tick(delay - 1);
    assert.equal(worker.attempts, attempts);
    t.mock.timers.tick(1);
    assert.equal(worker.attempts, attempts + 1);
    assert.equal(worker.sockets.length, 1);
  }

  assert.equal(errors.length, 9);
  assert.ok(
    errors.every((error) => error.message === 'socket construction failed'),
  );
  t.mock.timers.tick(29999);
  assert.equal(worker.sockets.length, 1);
  t.mock.timers.tick(1);
  assert.equal(worker.sockets.length, 2);
  worker.stop();
});
