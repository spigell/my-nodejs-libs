import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';

import { Logging } from '../logger/logger.js';
import { Server } from '../http/server.js';

const HEARTBEAT_MS = 3000;

const getFreePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

const connect = async (
  url: string,
  options: WebSocket.ClientOptions = {},
): Promise<WebSocket> => {
  const ws = new WebSocket(url, options);
  await once(ws, 'open');
  return ws;
};

// Advance the heartbeat interval and wait until each client has received the
// resulting ping, then give any automatic pong real time to reach the server.
const heartbeat = async (clients: WebSocket[]): Promise<void> => {
  const pings = clients.map((ws) => once(ws, 'ping'));
  mock.timers.tick(HEARTBEAT_MS);
  await Promise.all(pings);
  await delay(50);
};

void test('Server heartbeat terminates clients that stop answering pings and keeps responsive ones', async () => {
  // Only the heartbeat interval is mocked; sockets and setTimeout stay real.
  mock.timers.enable({ apis: ['setInterval'] });
  const server = new Server({
    logging: new Logging('error'),
    status: () => Promise.resolve({ ready: true, error: '' }),
  });
  try {
    server.addWsHandler('prices', () => {});
    const port = await getFreePort();
    server.start(port);
    const httpServer = (server as unknown as { httpServer: HttpServer })
      .httpServer;
    if (!httpServer.listening) {
      await once(httpServer, 'listening');
    }

    const url = `ws://127.0.0.1:${port}/streams?kind=prices`;
    const responsive = await connect(url);
    const stale = await connect(url, { autoPong: false });

    let responsiveClosed = false;
    responsive.on('close', () => {
      responsiveClosed = true;
    });
    const staleClosed = once(stale, 'close', {
      signal: AbortSignal.timeout(2000),
    }) as Promise<[number, Buffer]>;

    // First tick: both are marked alive from connect, so both get pinged.
    await heartbeat([responsive, stale]);
    assert.equal(stale.readyState, WebSocket.OPEN);

    // Second tick: the stale client never ponged, so the server terminates it,
    // while the responsive client is pinged again.
    await heartbeat([responsive]);
    const [code] = await staleClosed;
    assert.equal(code, 1006, 'stale client should be terminated abruptly');

    // Further ticks keep the responsive client connected.
    await heartbeat([responsive]);
    assert.equal(responsiveClosed, false);
    assert.equal(responsive.readyState, WebSocket.OPEN);

    responsive.close();
    await once(responsive, 'close');
  } finally {
    await server.stop();
    mock.timers.reset();
  }
});
