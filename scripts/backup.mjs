#!/usr/bin/env node
// Database backup with pg_dump. See RUNBOOK.md ("Backups" and "Restore").
//
//   npm run db:backup                         backs up DATABASE_URL (from the env or Umurongo_backend/.env)
//   BACKUP_DIR=D:/umurongo-backups KEEP=14 npm run db:backup
//   npm run db:backup -- --verify             also checks that the newest dump can be read back
//
// - Custom format (-Fc): compressed, and pg_restore can restore all of it or single tables.
// - The password goes to pg_dump in PGPASSWORD, never on the command line (visible in process lists).
// - Keeps the newest KEEP dumps (default 14) in BACKUP_DIR and deletes older ones.
// - Exit code 0 only when the dump finished and (with --verify) pg_restore could read its table of contents.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const verify = process.argv.includes('--verify');

function envFromFile(key) {
  try {
    const line = readFileSync(join(ROOT, 'Umurongo_backend', '.env'), 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith(`${key}=`));
    return line?.slice(key.length + 1).trim().replace(/^"|"$/g, '');
  } catch {
    return undefined;
  }
}

const url = process.env.DATABASE_URL ?? envFromFile('DATABASE_URL');
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const u = new URL(url);
const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
// Prisma adds its own query parameters (schema, connection_limit...) that pg_dump does not know.
const pgEnv = {
  ...process.env,
  PGHOST: u.hostname,
  PGPORT: u.port || '5432',
  PGUSER: decodeURIComponent(u.username),
  PGPASSWORD: decodeURIComponent(u.password),
  PGDATABASE: database,
  ...(u.searchParams.get('sslmode') ? { PGSSLMODE: u.searchParams.get('sslmode') } : {}),
};

function findTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  if (process.env.PG_BIN) return join(process.env.PG_BIN, exe);
  const win = ['18', '17', '16'].map((v) => `C:/Program Files/PostgreSQL/${v}/bin/${exe}`).find((p) => existsSync(p));
  return win ?? name; // otherwise rely on PATH
}

const dir = process.env.BACKUP_DIR ?? join(ROOT, 'backups');
const keep = Number(process.env.KEEP ?? 14);
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15); // UTC, e.g. 20261119-113000
const file = join(dir, `umurongo-${database}-${stamp}.dump`);

console.log(`Backing up ${database} on ${pgEnv.PGHOST}:${pgEnv.PGPORT} to ${file}`);
const started = Date.now();
const dump = spawnSync(findTool('pg_dump'), ['--format=custom', '--compress=6', '--no-owner', '--no-privileges', `--file=${file}`], { env: pgEnv, stdio: ['ignore', 'inherit', 'inherit'] });
if (dump.status !== 0) {
  console.error(`pg_dump failed (exit ${dump.status ?? dump.error?.message}).`);
  if (existsSync(file)) unlinkSync(file);
  process.exit(1);
}
const size = statSync(file).size;
console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s, ${(size / 1024).toFixed(0)} kB.`);

if (verify) {
  const list = spawnSync(findTool('pg_restore'), ['--list', file], { encoding: 'utf8' });
  const tables = (list.stdout ?? '').split('\n').filter((l) => / TABLE DATA /.test(l)).length;
  if (list.status !== 0 || tables === 0) {
    console.error('Verify failed: pg_restore cannot read the dump.');
    process.exit(1);
  }
  console.log(`Verified: the dump lists ${tables} tables with data.`);
}

// Rotation: keep the newest `keep` dumps of this database.
const mine = readdirSync(dir)
  .filter((f) => f.startsWith(`umurongo-${database}-`) && f.endsWith('.dump'))
  .sort()
  .reverse();
for (const old of mine.slice(keep)) {
  unlinkSync(join(dir, old));
  console.log(`Removed old backup ${old}`);
}
