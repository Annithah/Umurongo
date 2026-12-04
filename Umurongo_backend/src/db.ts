import { PrismaClient } from '@prisma/client';
import { env } from './env';

// Prisma's default pool is (2 x CPUs + 1) connections, 9 on a small 4-core host. A queue change
// makes every open screen refetch at once, so give the pool more room unless DATABASE_URL already
// sets connection_limit. DB_POOL_SIZE overrides the default of 20 (stay below the database's
// max_connections, e.g. a managed plan's limit, minus room for migrations and backups).
// connect_timeout: a busy laptop can need more than Prisma's 5 seconds to open a connection.
function withPool(url: string): string {
  if (/[?&]connection_limit=/.test(url)) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}connection_limit=${env.DB_POOL_SIZE}&pool_timeout=30&connect_timeout=30`;
}

export const prisma = new PrismaClient({ datasources: { db: { url: withPool(env.DATABASE_URL) } } });
