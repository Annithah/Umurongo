import { createServer } from 'node:http';
import { env } from './env';
import { createApp } from './app';
import { prisma } from './db';
import { attachRealtime } from './realtime';
import { startScheduler, stopScheduler } from './jobs/scheduler';

const app = createApp();
const server = createServer(app);
// Keep idle connections open longer than the client and proxy side (Node's 5 s default makes a
// busy client reuse a socket the server is just closing: "socket hang up").
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
attachRealtime(server);

server.listen(env.PORT, env.HOST, () => {
  console.log(`Umurongo API listening on http://localhost:${env.PORT}/api/health (SMS: ${env.SMS_MODE})`);
  if (env.JOBS_ENABLED) startScheduler();
});

async function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  stopScheduler();
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
