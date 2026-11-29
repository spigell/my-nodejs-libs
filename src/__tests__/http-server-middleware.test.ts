import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logging } from '../logger/logger.js';
import { X_REQUEST_ID_HEADER } from '../logger/middleware.js';
import { Server } from '../http/server.js';

const getFreePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

const startServer = async () => {
  const logging = new Logging('error');
  const logger = logging.getLogger();
  const debugMessages: string[] = [];
  logger.debug = ((message: string) => {
    debugMessages.push(message);
    return logger;
  }) as typeof logger.debug;

  const server = new Server({
    logging,
    status: () => Promise.resolve({ ready: true, error: '' }),
  });
  const seenRequestIds: unknown[] = [];
  server.addRoute('get', '/custom', (req, res) => {
    seenRequestIds.push(req.headers[X_REQUEST_ID_HEADER]);
    res.status(204).end();
  });

  const port = await getFreePort();
  server.start(port);
  const httpServer = (server as unknown as { httpServer: HttpServer })
    .httpServer;
  if (!httpServer.listening) {
    await once(httpServer, 'listening');
  }

  return {
    server,
    debugMessages,
    seenRequestIds,
    baseUrl: `http://127.0.0.1:${port}`,
  };
};

void test('Server runs request-logging middleware before addRoute routes', async () => {
  const { server, debugMessages, seenRequestIds, baseUrl } =
    await startServer();
  try {
    const res = await fetch(`${baseUrl}/custom`);
    assert.equal(res.status, 204);
    assert.equal(seenRequestIds.length, 1);
    assert.equal(typeof seenRequestIds[0], 'string');
    assert.ok((seenRequestIds[0] as string).length > 0);
    assert.equal(
      debugMessages.filter((m) => m === 'Incoming request').length,
      1,
    );
  } finally {
    await server.stop();
  }
});

void test('Server runs request-logging middleware before /healthz', async () => {
  const { server, debugMessages, baseUrl } = await startServer();
  try {
    const res = await fetch(`${baseUrl}/healthz`);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(
      debugMessages.filter((m) => m === 'Incoming request').length,
      1,
    );
  } finally {
    await server.stop();
  }
});
