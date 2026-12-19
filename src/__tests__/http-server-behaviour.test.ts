import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import WebSocket from 'ws';

import { Logging } from '../logger/logger.js';
import { Server } from '../http/server.js';
import { startOnFreePort } from './helpers/free-port.js';

const newServer = (ready = true) =>
  new Server({
    logging: new Logging('error'),
    status: () =>
      Promise.resolve({ ready, error: ready ? '' : 'not ready yet' }),
  });

void test('Server /healthz returns 200 with the status when the app is ready', async () => {
  const server = newServer(true);
  try {
    const port = await startOnFreePort(server);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ready: true, error: '' });
  } finally {
    await server.stop();
  }
});

void test('Server /healthz returns 500 with the status when the app is not ready', async () => {
  const server = newServer(false);
  try {
    const port = await startOnFreePort(server);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), {
      ready: false,
      error: 'not ready yet',
    });
  } finally {
    await server.stop();
  }
});

void test('Server addRoute refuses to overwrite internal routes', async () => {
  const server = newServer();
  try {
    for (const path of ['/metrics', '/healthz', '/streams']) {
      assert.throws(
        () => server.addRoute('get', path, (_req, res) => res.end()),
        { message: `Refusing to rewrite internal route ${path}` },
      );
    }
    // Non-internal paths are still accepted.
    server.addRoute('post', '/custom', (_req, res) => res.end());
    await startOnFreePort(server);
  } finally {
    await server.stop();
  }
});

void test('Server addWsHandler throws on a duplicate kind', async () => {
  const server = newServer();
  try {
    server.addWsHandler('prices', () => {});
    assert.throws(() => server.addWsHandler('prices', () => {}), {
      message: "WebSocket kind 'prices' is already registered.",
    });
    await startOnFreePort(server);
  } finally {
    await server.stop();
  }
});

void test('Server broadcast throws for an unknown kind', async () => {
  const server = newServer();
  try {
    await startOnFreePort(server);
    assert.throws(() => server.broadcast({ kind: 'missing', data: 1 }), {
      message: "No WebSocket server found for kind 'missing'",
    });
  } finally {
    await server.stop();
  }
});

void test('Server broadcast sends JSON only to open clients of the given kind', async () => {
  const server = newServer();
  const clients: WebSocket[] = [];
  try {
    let pricesConnected = 0;
    let tradesConnected = 0;
    let tradesSendCalls = 0;
    const pricesReady = new Promise<void>((resolve) => {
      server.addWsHandler('prices', () => {
        if (++pricesConnected === 2) resolve();
      });
    });
    const tradesReady = new Promise<void>((resolve) => {
      server.addWsHandler('trades', (ws) => {
        const send = ws.send.bind(ws);
        ws.send = (data) => {
          tradesSendCalls++;
          send(data);
        };
        if (++tradesConnected === 1) resolve();
      });
    });
    const port = await startOnFreePort(server);
    const url = (kind: string) => `ws://127.0.0.1:${port}/streams?kind=${kind}`;

    const received = new Map<WebSocket, string[]>();
    for (const kind of ['prices', 'prices', 'trades']) {
      const ws = new WebSocket(url(kind));
      received.set(ws, []);
      ws.on('message', (data: Buffer) =>
        received.get(ws)!.push(data.toString()),
      );
      clients.push(ws);
    }
    await Promise.all([pricesReady, tradesReady]);

    const message = { kind: 'prices', data: { btc: 1, eth: [2, 3] } };
    const [p1, p2, t1] = clients as [WebSocket, WebSocket, WebSocket];
    const gotMessage = Promise.all([once(p1, 'message'), once(p2, 'message')]);
    server.broadcast(message);
    assert.equal(tradesSendCalls, 0);
    await gotMessage;

    assert.deepEqual(received.get(p1), [JSON.stringify(message)]);
    assert.deepEqual(received.get(p2), [JSON.stringify(message)]);
    assert.deepEqual(received.get(t1), []);
    assert.deepEqual(JSON.parse(received.get(p1)![0]!), message);
  } finally {
    for (const ws of clients) ws.terminate();
    await server.stop();
  }
});

void test('Server broadcast continues after a client send throws', async () => {
  const server = newServer();
  const clients: WebSocket[] = [];
  try {
    let connections = 0;
    server.addWsHandler('prices', (ws) => {
      if (++connections === 1) {
        ws.send = () => {
          throw new Error('send failed');
        };
      }
    });
    const port = await startOnFreePort(server);
    const url = `ws://127.0.0.1:${port}/streams?kind=prices`;
    const broken = new WebSocket(url);
    const healthy = new WebSocket(url);
    clients.push(broken, healthy);
    await Promise.all([once(broken, 'open'), once(healthy, 'open')]);

    const message = { kind: 'prices', data: { btc: 1 } };
    const received = once(healthy, 'message', {
      signal: AbortSignal.timeout(2000),
    });
    assert.doesNotThrow(() => server.broadcast(message));
    const [data] = (await received) as [Buffer];
    assert.equal(data.toString(), JSON.stringify(message));
  } finally {
    for (const ws of clients) ws.terminate();
    await server.stop();
  }
});

void test('Server stop resolves and cleans up when the server was never started', async () => {
  const server = newServer();
  server.addWsHandler('prices', () => {});
  const internals = server as unknown as {
    httpServer: HttpServer;
    wsServers: Map<string, unknown>;
    wsHeartbeatIntervals: Map<string, NodeJS.Timeout>;
  };
  assert.equal(internals.httpServer.listening, false);
  assert.equal(internals.wsServers.size, 1);
  assert.equal(internals.wsHeartbeatIntervals.size, 1);

  await server.stop();

  assert.equal(internals.wsServers.size, 0);
  assert.equal(internals.wsHeartbeatIntervals.size, 0);
});

void test('Server stop resolves when called twice after startup', async () => {
  const server = newServer();
  await startOnFreePort(server);
  await server.stop();
  await server.stop();
});

void test('Server stop still rejects on other close failures', async () => {
  const server = newServer();
  const { httpServer } = server as unknown as { httpServer: HttpServer };
  const failure = Object.assign(new Error('close failed'), { code: 'EOTHER' });
  httpServer.close = (callback?: (error?: Error) => void) => {
    callback?.(failure);
    return httpServer;
  };
  await assert.rejects(server.stop(), failure);
});
