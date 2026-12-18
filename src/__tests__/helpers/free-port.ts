import { once } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Server } from '../../http/server.js';

// Starts the server on a free port and resolves once it is listening.
export const startOnFreePort = async (server: Server): Promise<number> => {
  server.start(0);
  // Server keeps its node:http server private; reach it to await 'listening'.
  const httpServer = (server as unknown as { httpServer: HttpServer })
    .httpServer;
  if (!httpServer.listening) {
    await once(httpServer, 'listening');
  }
  return (httpServer.address() as AddressInfo).port;
};
