import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';

import { Logging } from '../logger/logger.js';
import { Server } from '../http/server.js';
import { startOnFreePort } from './helpers/free-port.js';

const HEARTBEAT_MS = 3000;

const newServer = () =>
  new Server({
    logging: new Logging('error'),
    status: () => Promise.resolve({ ready: true, error: '' }),
  });

const scrape = async (port: number): Promise<string> => {
  const res = await fetch(`http://127.0.0.1:${port}/metrics`);
  assert.equal(res.status, 200);
  return res.text();
};

void test('Server setInfoMetric exposes a <subsystem>_info gauge set to 1 on /metrics', async () => {
  const server = newServer();
  try {
    server.setInfoMetric('demo', { version: 'v1' });
    const port = await startOnFreePort(server);

    const body = await scrape(port);
    assert.match(body, /^demo_info\{version="v1"\} 1$/m);
  } finally {
    await server.stop();
  }
});

void test('Server heartbeat publishes the connected WebSocket client count on /metrics', async () => {
  // Only the heartbeat interval is mocked; sockets and HTTP stay real.
  mock.timers.enable({ apis: ['setInterval'] });
  const server = newServer();
  try {
    server.addWsHandler('prices', () => {});
    const port = await startOnFreePort(server);

    const client = new WebSocket(`ws://127.0.0.1:${port}/streams?kind=prices`);
    await once(client, 'open');

    // Before the heartbeat runs the gauge still holds its registered value.
    assert.match(
      await scrape(port),
      /^http_server_ws_clients_connected\{kind="prices"\} 0$/m,
    );

    // Run the heartbeat once; wait for its ping so the tick has completed.
    const pinged = once(client, 'ping', { signal: AbortSignal.timeout(2000) });
    mock.timers.tick(HEARTBEAT_MS);
    await pinged;

    assert.match(
      await scrape(port),
      /^http_server_ws_clients_connected\{kind="prices"\} 1$/m,
    );

    client.close();
    await once(client, 'close');
  } finally {
    await server.stop();
    mock.timers.reset();
  }
});
