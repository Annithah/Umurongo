#!/usr/bin/env node
// Umurongo load test: one busy pilot day, time-compressed.
//
//   npm run load:test                      (defaults below)
//   DURATION_S=300 SPEED=30 LOAD_PORT=4100 npm run load:test
//
// What it does, against the TEST database (TEST_DATABASE_URL in Umurongo_backend/.env, never the
// dev data):
//   1. Re-seeds the demo facilities and starts its own API on LOAD_PORT (default 4100).
//   2. Opens 20 staff clients, 3 TVs and 200 patient pages. Each one is a real Socket.IO client
//      that refetches over HTTP when an event arrives (coalesced 150 ms) and every 30 s, exactly
//      like the web app does.
//   3. Runs the day at SPEED x real time: reception registers walk-ins at a peak rate (30 per hour
//      real time, about 300 tickets a day with next steps), 9 clinicians and counters call, start,
//      refer and finish. Every new walk-in also opens a patient page.
//   4. Kills the API (crash), restarts it and measures how the sockets reconnect and refetch.
//   5. A short autocannon stress on the two public endpoints to show the headroom.
// Results are printed and written to scripts/load/results.json.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import autocannon from 'autocannon';
import { io } from 'socket.io-client';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const API_DIR = join(ROOT, 'Umurongo_backend');
// Read the API's .env without loading it into this process (its PORT and DATABASE_URL are the dev ones).
let fileEnv = {};
try {
  fileEnv = dotenv.parse(readFileSync(join(API_DIR, '.env')));
} catch {}
const DB = process.env.TEST_DATABASE_URL ?? fileEnv.TEST_DATABASE_URL;
if (!DB) {
  console.error('TEST_DATABASE_URL is not set (Umurongo_backend/.env). The load test never uses the dev database.');
  process.exit(1);
}

const PORT = Number(process.env.LOAD_PORT ?? 4100);
const BASE = `http://127.0.0.1:${PORT}`;
const DURATION_S = Number(process.env.DURATION_S ?? 180);
const SPEED = Number(process.env.SPEED ?? 30); // 30 x real time: 3 minutes = 90 minutes of a busy morning
const PATIENT_PAGES = Number(process.env.PATIENT_PAGES ?? 200);
const WALK_INS_PER_HOUR = Number(process.env.WALK_INS_PER_HOUR ?? 30); // peak; ~300 tickets/day incl. next steps
const PASSWORD = 'demo1234';
const RESULTS = join(ROOT, 'scripts', 'load', 'results.json');
const API_LOG = join(ROOT, 'scripts', 'load', 'api.log');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms * (0.5 + Math.random());
let running = true;
let crashAt = null; // set when the API is killed: any connect after it counts as a reconnect

// ─── Latency bookkeeping ────────────────────────────────────────────────────
const samples = new Map(); // route -> { ms: number[], errors: number, statuses: Map }
function record(route, ms, status, expected = []) {
  if (!samples.has(route)) samples.set(route, { ms: [], errors: 0, statuses: new Map() });
  const s = samples.get(route);
  s.ms.push(ms);
  s.statuses.set(status, (s.statuses.get(status) ?? 0) + 1);
  if (!(status >= 200 && status < 300) && !expected.includes(status)) s.errors++;
}
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);
function summary() {
  const rows = [];
  for (const [route, s] of samples) {
    const sorted = [...s.ms].sort((a, b) => a - b);
    rows.push({ route, count: sorted.length, errors: s.errors, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99), max: sorted.at(-1), statuses: Object.fromEntries(s.statuses) });
  }
  return rows.sort((a, b) => b.count - a.count);
}

async function call(route, method, path, { token, body, expected } = {}) {
  const t0 = performance.now();
  let status = 0;
  let json = null;
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch {
    status = 0; // connection refused / reset (e.g. during the crash test)
  }
  record(route, performance.now() - t0, status, expected);
  return { status, body: json };
}

// ─── API process ────────────────────────────────────────────────────────────
let api = null;
const log = createWriteStream(API_LOG, { flags: 'w' });
function startApi() {
  api = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL: DB, PORT: String(PORT), NODE_ENV: 'development', JOBS_ENABLED: 'false', SMS_MODE: 'simulate', RATE_LIMITS: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.pipe(log, { end: false });
  api.stderr.pipe(log, { end: false });
  return api;
}
async function waitHealthy(timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return performance.now();
    } catch {}
    await sleep(100);
  }
  throw new Error('API did not become healthy; see scripts/load/api.log');
}
async function seed() {
  const p = spawn(process.execPath, ['--import', 'tsx', 'prisma/seed.ts'], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: DB }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.pipe(log, { end: false });
  p.stderr.pipe(log, { end: false });
  const [code] = await once(p, 'exit');
  if (code !== 0) throw new Error('Seeding the test database failed; see scripts/load/api.log');
}

// ─── Clients ────────────────────────────────────────────────────────────────
const clients = []; // every socket client: { kind, socket, refetch, ... }

function coalesce(fn, ms = 150) {
  let timer = null;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  };
}

/** A screen: a socket in some rooms that refetches on events, on reconnect and every 30 s. */
function openClient(kind, { rooms, events, token, refetch }) {
  const socket = io(BASE, { transports: ['websocket'], forceNew: true, reconnectionDelay: 1000, reconnectionDelayMax: 10_000, auth: { token } });
  const c = { kind, socket, rooms, refetch, events: 0, connects: 0, lastDisconnectAt: null, reconnectedAt: null, gotQueueUpdate: null };
  const soon = coalesce(() => running && refetch('event'));
  socket.on('connect', () => {
    socket.emit('join', rooms);
    c.connects++;
    if (crashAt !== null && performance.now() > crashAt) {
      c.reconnectedAt = performance.now();
      refetch('reconnect');
    }
  });
  socket.on('disconnect', () => {
    c.lastDisconnectAt = performance.now();
  });
  for (const e of events) {
    socket.on(e, () => {
      c.events++;
      if (e === 'queue:update') c.gotQueueUpdate = performance.now();
      soon();
    });
  }
  c.poll = setInterval(() => running && refetch('poll'), 30_000);
  refetch('open');
  clients.push(c);
  return c;
}

const PATIENT_EVENTS = ['ticket:update', 'queue:update', 'config:changed'];
const STAFF_EVENTS = ['queue:update', 'ticket:update', 'staff:status', 'config:changed'];
const TV_EVENTS = ['queue:update', 'call:new', 'staff:status', 'config:changed'];

function openPatientPage(ticket, departmentId) {
  const route = (why) => (why === 'reconnect' ? 'GET /public/tickets/:token (after reconnect)' : 'GET /public/tickets/:token');
  return openClient('patient', {
    rooms: [`ticket:${ticket.publicToken}`, `department:${departmentId}`],
    events: PATIENT_EVENTS,
    refetch: (why) => call(route(why), 'GET', `/api/public/tickets/${ticket.publicToken}`),
  });
}

// ─── Main ───────────────────────────────────────────────────────────────────
async function main() {
  console.log(`Load test: ${PATIENT_PAGES} patient pages, 20 staff, 3 TVs, ${DURATION_S}s at ${SPEED}x real time`);
  await seed();
  startApi();
  await waitHealthy();

  const login = async (email) => (await call('POST /auth/login', 'POST', '/api/auth/login', { body: { email, password: PASSWORD } })).body.token;
  const reception = await login('reception@dh.demo');
  const admin = await login('admin@dh.demo');
  const departments = (await call('GET /departments', 'GET', '/api/departments', { token: reception })).body;
  const byCode = Object.fromEntries(departments.map((d) => [d.code, d]));

  // Everyone who serves is on duty (the seed has one doctor off duty and one in surgery).
  const SERVERS = [
    ['claudine@dh.demo', 'OPD'],
    ['eric@dh.demo', 'OPD'],
    ['grace@dh.demo', 'OPD'],
    ['jeanbosco@dh.demo', 'OPD'],
    ['alice@dh.demo', 'PED'],
    ['patrick@dh.demo', 'MAT'],
    ['diane@dh.demo', 'LAB'],
    ['cashier@dh.demo', 'CSH'],
    ['samuel@dh.demo', 'PHA'],
  ];
  const servers = [];
  for (const [email, code] of SERVERS) {
    const token = await login(email);
    if (!token) throw new Error(`Cannot sign in ${email}`);
    const me = (await call('GET /staff/me', 'GET', '/api/staff/me', { token })).body;
    await call('PATCH /staff/:id/status', 'PATCH', `/api/staff/${me.id}/status`, { token: reception, body: { status: 'AVAILABLE' } });
    servers.push({ token, code, id: me.id });
  }

  // 20 staff screens: 9 "My queue", 9 reception boards, 2 admin dashboards.
  for (const s of servers) {
    openClient('staff', { rooms: ['hospital:dh-demo'], events: STAFF_EVENTS, token: s.token, refetch: () => call('GET /me/queue', 'GET', '/api/me/queue', { token: s.token }) });
  }
  const boardDepts = ['OPD', 'OPD', 'OPD', 'PED', 'MAT', 'LAB', 'CSH', 'PHA', 'OPD'];
  for (const code of boardDepts) {
    openClient('staff', {
      rooms: ['hospital:dh-demo'],
      events: STAFF_EVENTS,
      token: reception,
      refetch: () => Promise.all([call('GET /queues/:id', 'GET', `/api/queues/${byCode[code].id}`, { token: reception }), call('GET /departments', 'GET', '/api/departments', { token: reception })]),
    });
  }
  for (let i = 0; i < 2; i++) {
    openClient('staff', {
      rooms: ['hospital:dh-demo'],
      events: STAFF_EVENTS,
      token: admin,
      refetch: () => Promise.all([call('GET /departments', 'GET', '/api/departments', { token: admin }), call('GET /staff', 'GET', '/api/staff', { token: admin })]),
    });
  }
  for (let i = 0; i < 3; i++) {
    openClient('tv', { rooms: ['tv:dh-demo'], events: TV_EVENTS, refetch: () => call('GET /public/tv/:id', 'GET', '/api/public/tv/dh-demo') });
  }

  // 200 patients already in line with their page open (OPD 60%, PED 25%, MAT 15%).
  const pickDept = () => {
    const r = Math.random();
    return r < 0.6 ? 'OPD' : r < 0.85 ? 'PED' : 'MAT';
  };
  const NAMES = ['Aline', 'Eric', 'Joy', 'Kalisa', 'Ange', 'Olivier', 'Grace', 'Fiona', 'J. B.', 'P. U.'];
  let registered = 0;
  async function register() {
    const code = pickDept();
    const phone = Math.random() < 0.7 ? `078${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}` : '';
    const r = await call('POST /walk-ins', 'POST', '/api/walk-ins', {
      token: reception,
      body: { departmentId: byCode[code].id, displayName: NAMES[registered % NAMES.length], phone, language: Math.random() < 0.8 ? 'RW' : 'EN' },
    });
    if (r.status === 201) {
      registered++;
      openPatientPage(r.body.ticket, byCode[code].id);
    }
  }
  for (let i = 0; i < PATIENT_PAGES; i++) await register();
  // The 200 setup registrations are not part of the measured workload.
  samples.delete('POST /walk-ins');
  console.log(`Setup done: ${clients.length} clients open. Running the day...`);
  await sleep(2000);
  for (const k of [...samples.keys()]) samples.delete(k);

  // ─── The day, compressed ───────────────────────────────────────────────
  const realMin = 60_000 / SPEED; // one real minute in test time
  const next = { OPD: () => (Math.random() < 0.5 ? 'LAB' : Math.random() < 0.4 ? 'PHA' : null), LAB: () => 'CSH', CSH: () => 'PHA', PHA: () => null };
  next.PED = next.OPD;
  next.MAT = next.OPD;

  async function serve(s) {
    const avg = byCode[s.code].avgMinutes ?? 12;
    while (running) {
      const r = await call('POST /me/call-next', 'POST', '/api/me/call-next', { token: s.token, expected: [404] });
      if (r.status !== 200) {
        await sleep(jitter(1.5 * realMin));
        continue;
      }
      await sleep(jitter(1.5 * realMin)); // the patient walks to the room
      if (!running) break;
      await call('POST /me/start', 'POST', '/api/me/start', { token: s.token });
      await sleep(jitter(avg * realMin));
      if (!running) break;
      const to = next[s.code]();
      if (to) await call('POST /me/refer', 'POST', '/api/me/refer', { token: s.token, body: { departmentId: byCode[to].id } });
      else await call('POST /me/finish', 'POST', '/api/me/finish', { token: s.token });
    }
  }
  async function arrivals() {
    const every = (60 / WALK_INS_PER_HOUR) * realMin;
    while (running) {
      await sleep(jitter(every));
      if (running) await register();
    }
  }

  const t0 = performance.now();
  const workers = [...servers.map(serve), arrivals()];
  await sleep(DURATION_S * 1000);
  running = false;
  await Promise.allSettled(workers.map((w) => Promise.race([w, sleep(5000)])));
  const dayMs = performance.now() - t0;
  const day = summary();
  // A 300-ticket day is about 900 writes (register or refer, call, start, finish) over 8 busy hours.
  const writes = day.filter((d) => d.route.startsWith('POST ')).reduce((n, d) => n + d.count, 0);
  const writesPerMin = writes / (dayMs / 60_000);
  const DAY_AVG_WRITES_PER_MIN = 900 / (8 * 60);
  const reads = day.filter((d) => d.route.startsWith('GET ')).reduce((n, d) => n + d.count, 0);
  const patientReqs = samples.get('GET /public/tickets/:token')?.ms.length ?? 0;
  const patientPerMinReal = (patientReqs / (dayMs / 60_000)) / SPEED;
  console.log(`Day done. ${registered - PATIENT_PAGES} walk-ins during the run, ${clients.length} clients.`);

  // ─── Crash and reconnect ───────────────────────────────────────────────
  for (const k of [...samples.keys()]) samples.delete(k);
  running = true;
  for (const c of clients) {
    c.reconnectedAt = null;
    c.lastDisconnectAt = null;
  }
  const killedAt = performance.now();
  crashAt = killedAt;
  api.kill('SIGKILL');
  await once(api, 'exit');
  await sleep(3000); // a 3 s outage (crash, then the platform restarts the process)
  startApi();
  const readyAt = await waitHealthy();
  // Requests made while the API was down fail by design; measure from the moment it is back.
  for (const k of [...samples.keys()]) samples.delete(k);
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline && clients.some((c) => !c.reconnectedAt)) await sleep(100);
  await sleep(1500); // let the reconnect refetches finish
  const reconnected = clients.filter((c) => c.reconnectedAt);
  const afterReady = reconnected.map((c) => c.reconnectedAt - readyAt).sort((a, b) => a - b);
  const outage = reconnected.map((c) => c.reconnectedAt - (c.lastDisconnectAt ?? killedAt)).sort((a, b) => a - b);
  const reconnectRefetch = summary();

  // Are rooms joined again? One OPD call must reach every OPD patient page.
  const opdPages = clients.filter((c) => c.kind === 'patient' && c.rooms[1] === `department:${byCode.OPD.id}`);
  for (const c of opdPages) c.gotQueueUpdate = null;
  running = false;
  const before = performance.now();
  // Finish or call with the first OPD doctor, whichever applies.
  const opd = servers.find((s) => s.code === 'OPD');
  let r = await call('POST /me/call-next', 'POST', '/api/me/call-next', { token: opd.token, expected: [404, 409] });
  if (r.status === 409) r = await call('POST /me/finish', 'POST', '/api/me/finish', { token: opd.token });
  await sleep(3000);
  const delivered = opdPages.filter((c) => c.gotQueueUpdate && c.gotQueueUpdate > before);
  const deliveryMs = delivered.map((c) => c.gotQueueUpdate - before).sort((a, b) => a - b);

  // ─── Stress: how far above the pilot load the public endpoints go ───────
  for (const c of clients) {
    clearInterval(c.poll);
    c.socket.close();
  }
  const tokens = clients.filter((c) => c.kind === 'patient').map((c) => c.rooms[0].slice('ticket:'.length));
  let i = 0;
  const stressTicket = await autocannon({
    url: BASE,
    connections: 50,
    duration: 20,
    requests: [{ method: 'GET', setupRequest: (req) => ({ ...req, path: `/api/public/tickets/${tokens[i++ % tokens.length]}` }) }],
  });
  const stressTv = await autocannon({ url: `${BASE}/api/public/tv/dh-demo`, connections: 20, duration: 15 });
  const ac = (x) => ({ rpsAvg: x.requests.average, p50: x.latency.p50, p90: x.latency.p90, p97_5: x.latency.p97_5, p99: x.latency.p99, max: x.latency.max, non2xx: x.non2xx, errors: x.errors, timeouts: x.timeouts });

  const results = {
    at: new Date().toISOString(),
    config: { DURATION_S, SPEED, PATIENT_PAGES, WALK_INS_PER_HOUR, staff: 20, tvs: 3, clientsAtEnd: clients.length },
    day: {
      walkInsDuringRun: registered - PATIENT_PAGES,
      writesPerMinute: +writesPerMin.toFixed(1),
      timesAverageOf300TicketDay: +(writesPerMin / DAY_AVG_WRITES_PER_MIN).toFixed(1),
      readsPerSecond: +(reads / (dayMs / 1000)).toFixed(1),
      routes: day,
      patientPageRequestsPerMinuteAtRealSpeed: Math.round(patientPerMinReal),
    },
    reconnect: {
      outageMs: 3000,
      clients: clients.length,
      reconnected: reconnected.length,
      msAfterServerReady: { p50: pct(afterReady, 50), p95: pct(afterReady, 95), max: afterReady.at(-1) },
      totalOutageSeenByClientsMs: { p50: pct(outage, 50), p95: pct(outage, 95), max: outage.at(-1) },
      refetchAfterReconnect: reconnectRefetch,
      eventsAfterReconnect: { opdPages: opdPages.length, received: delivered.length, p95Ms: pct(deliveryMs, 95) },
    },
    stress: { patientPage50Connections: ac(stressTicket), tv20Connections: ac(stressTv) },
  };
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));

  const fmt = (v) => (v == null ? '-' : Math.round(v));
  console.log('\nDay (measured over the run):');
  console.table(day.map((d) => ({ route: d.route, count: d.count, errors: d.errors, p50: fmt(d.p50), p95: fmt(d.p95), p99: fmt(d.p99), max: fmt(d.max) })));
  console.log(`Writes: ${writesPerMin.toFixed(1)}/min = ${(writesPerMin / DAY_AVG_WRITES_PER_MIN).toFixed(1)}x the average of a 300-ticket day. Reads: ${(reads / (dayMs / 1000)).toFixed(1)}/s.`);
  console.log(`Patient page requests per minute at real speed (all pages): ${Math.round(patientPerMinReal)}`);
  console.log('\nReconnect after a crash and a 3 s outage:', JSON.stringify(results.reconnect, (k, v) => (k === 'refetchAfterReconnect' ? undefined : v), 2));
  console.table(reconnectRefetch.map((d) => ({ route: d.route, count: d.count, errors: d.errors, p50: fmt(d.p50), p95: fmt(d.p95), max: fmt(d.max) })));
  console.log('\nStress (autocannon):');
  console.table({ patientPage: results.stress.patientPage50Connections, tv: results.stress.tv20Connections });
  console.log(`\nWritten to ${RESULTS}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    running = false;
    for (const c of clients) {
      clearInterval(c.poll);
      c.socket.close();
    }
    api?.kill('SIGKILL');
    setTimeout(() => process.exit(), 500).unref();
  });
