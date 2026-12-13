import { once } from 'node:events';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Server } from '../../http/server.js';

export const getFreePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

// Starts the server on a free port and resolves once it is listening.
export const startOnFreePort = async (server: Server): Promise<number> => {
  const port = await getFreePort();
  server.start(port);
  // Server keeps its node:http server private; reach it to await 'listening'.
  const httpServer = (server as unknown as { httpServer: HttpServer })
    .httpServer;
  if (!httpServer.listening) {
    await once(httpServer, 'listening');
  }
  return port;
};
