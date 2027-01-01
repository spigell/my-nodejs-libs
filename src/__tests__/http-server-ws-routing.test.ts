import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  type ClientRequest,
  type IncomingMessage,
} from 'node:http';
import { connect } from 'node:net';
import WebSocket from 'ws';

import { Logging } from '../logger/logger.js';
import { Server, X_APP_ID_HEADER } from '../http/server.js';
import { startOnFreePort } from './helpers/free-port.js';

const startServer = async () => {
  const server = new Server({
    logging: new Logging('error'),
    status: () => Promise.resolve({ ready: true, error: '' }),
  });
  const connections: Array<{ appId: unknown; url: string | undefined }> = [];
  server.addWsHandler('prices', (ws, req) => {
    connections.push({ appId: req.headers[X_APP_ID_HEADER], url: req.url });
    ws.send('hello');
  });

  const port = await startOnFreePort(server);

  return { server, connections, baseUrl: `ws://127.0.0.1:${port}` };
};

const expectRejected = async (url: string): Promise<number | undefined> => {
  const ws = new WebSocket(url);
  const [req, res] = (await once(ws, 'unexpected-response')) as [
    ClientRequest,
    IncomingMessage,
  ];
  // With an 'unexpected-response' listener, ws leaves request cleanup to us.
  req.destroy();
  return res.statusCode;
};

void test('Server routes /streams upgrades to the registered kind handler', async () => {
  const { server, connections, baseUrl } = await startServer();
  try {
    const ws = new WebSocket(`${baseUrl}/streams?kind=prices`, {
      headers: { [X_APP_ID_HEADER]: 'app-1' },
    });
    const [data] = (await once(ws, 'message')) as [Buffer];
    assert.equal(data.toString(), 'hello');
    assert.deepEqual(connections, [
      { appId: 'app-1', url: '/streams?kind=prices' },
    ]);
    ws.close();
    await once(ws, 'close');
  } finally {
    await server.stop();
  }
});

void test('Server closes a client whose connection handler throws and accepts another', async () => {
  const server = new Server({
    logging: new Logging('error'),
    status: () => Promise.resolve({ ready: true, error: '' }),
  });
  let connections = 0;
  server.addWsHandler('prices', (ws) => {
    if (++connections === 1) {
      throw new Error('connection handler failed');
    }
    ws.send('hello');
  });
  const port = await startOnFreePort(server);
  const baseUrl = `ws://127.0.0.1:${port}/streams?kind=prices`;

  try {
    const failed = new WebSocket(baseUrl);
    const [code] = (await once(failed, 'close', {
      signal: AbortSignal.timeout(2000),
    })) as [number];
    assert.equal(code, 1006);

    const next = new WebSocket(baseUrl);
    const [data] = (await once(next, 'message', {
      signal: AbortSignal.timeout(2000),
    })) as [Buffer];
    assert.equal(data.toString(), 'hello');
    next.close();
    await once(next, 'close');
    assert.equal(connections, 2);
  } finally {
    await server.stop();
  }
});

void test('Server logs the error and client app when a connection handler throws', async () => {
  const logging = new Logging('error');
  const logger = logging.getLogger();
  const logged: Array<{ message: unknown; meta: unknown }> = [];
  const originalError = logger.error.bind(logger);
  logger.error = ((message: unknown, meta: unknown) => {
    logged.push({ message, meta });
    return logger;
  }) as typeof logger.error;
  const server = new Server({
    logging,
    status: () => Promise.resolve({ ready: true, error: '' }),
  });
  server.addWsHandler('prices', () => {
    throw new Error('connection handler failed');
  });
  const port = await startOnFreePort(server);

  try {
    const failed = new WebSocket(
      `ws://127.0.0.1:${port}/streams?kind=prices`,
      { headers: { [X_APP_ID_HEADER]: 'app-failing' } },
    );
    await once(failed, 'close', { signal: AbortSignal.timeout(2000) });
    assert.deepEqual(logged, [
      {
        message: 'websocket connection handler failed',
        meta: { app: 'app-failing', error: 'connection handler failed' },
      },
    ]);
  } finally {
    logger.error = originalError;
    await server.stop();
  }
});

void test('Server rejects upgrades for unknown kinds, missing kinds, and other paths', async () => {
  const { server, connections, baseUrl } = await startServer();
  try {
    assert.equal(await expectRejected(`${baseUrl}/streams?kind=unknown`), 404);
    assert.equal(await expectRejected(`${baseUrl}/streams`), 400);
    assert.equal(await expectRejected(`${baseUrl}/other?kind=prices`), 404);
    assert.deepEqual(connections, []);
  } finally {
    await server.stop();
  }
});

const sendRawUpgrade = async (port: number, host: string): Promise<string> => {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.write(
    [
      'GET /streams?kind=prices HTTP/1.1',
      `Host: ${host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      '',
      '',
    ].join('\r\n'),
  );
  try {
    // Bounded wait: without the fix the server never answers or closes.
    await once(socket, 'close', { signal: AbortSignal.timeout(2000) });
  } finally {
    socket.destroy();
  }
  return Buffer.concat(chunks).toString('latin1');
};

void test('Server rejects upgrades with a malformed Host header with 400', async () => {
  const { server, connections, baseUrl } = await startServer();
  try {
    const port = Number(new URL(baseUrl).port);
    const response = await sendRawUpgrade(port, 'bad host');
    assert.ok(
      response.startsWith('HTTP/1.1 400'),
      `unexpected response: ${JSON.stringify(response)}`,
    );
    assert.deepEqual(connections, []);

    const ws = new WebSocket(`${baseUrl}/streams?kind=prices`);
    const [data] = (await once(ws, 'message')) as [Buffer];
    assert.equal(data.toString(), 'hello');
    ws.close();
    await once(ws, 'close');
  } finally {
    await server.stop();
  }
});

void test('Server survives a malformed WebSocket client frame', async () => {
  const { server, baseUrl } = await startServer();
  const socket = connect(Number(new URL(baseUrl).port), '127.0.0.1');
  try {
    await once(socket, 'connect');
    const upgrade = once(socket, 'data', {
      signal: AbortSignal.timeout(2000),
    });
    socket.write(
      [
        'GET /streams?kind=prices HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
      ].join('\r\n'),
    );
    const [response] = (await upgrade) as [Buffer];
    assert.ok(response.toString('latin1').startsWith('HTTP/1.1 101'));

    const closed = once(socket, 'close', {
      signal: AbortSignal.timeout(2000),
    });
    socket.write(Buffer.from([0x81, 0x01, 0x61])); // Unmasked text frame.
    await closed;

    const health = await fetch(`${baseUrl.replace('ws:', 'http:')}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    socket.destroy();
    await server.stop();
  }
});
