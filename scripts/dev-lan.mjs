// npm run dev:lan: the API and the web app, reachable from phones on the same Wi-Fi.
// Finds this laptop's Wi-Fi address, uses it in every QR code and SMS link (PUBLIC_BASE_URL) and
// allows it in CORS and Socket.IO. See PHONE_TESTING.md.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

const WEB_PORT = 5173;
const API_PORT = Number(process.env.PORT ?? 4000);

/** Real network addresses first: virtual adapters (WSL, VirtualBox, Docker, VPN) are not reachable from a phone. */
function lanAddress(interfaces = networkInterfaces()) {
  const virtual = /vethernet|virtual|vmware|vbox|docker|wsl|hyper-v|loopback|tailscale|zerotier|vpn|tun|tap/i;
  const score = (name, ip) =>
    (virtual.test(name) ? 100 : 0) + (/wi-?fi|wlan|wireless|^wl/i.test(name) ? 0 : 10) + (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2) + (ip.startsWith('169.254.') ? 500 : 0);
  return Object.entries(interfaces)
    .flatMap(([name, list]) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, ip: a.address, score: score(name, a.address) })))
    .sort((a, b) => a.score - b.score)[0];
}

const found = process.env.LAN_IP ? { name: 'LAN_IP', ip: process.env.LAN_IP } : lanAddress();
if (!found) {
  console.error('No network address found. Connect this laptop to Wi-Fi (or a phone hotspot) and try again.');
  process.exit(1);
}
const base = `http://${found.ip}:${WEB_PORT}`;

// The private local database (Windows), if it is there and not running yet.
if (process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, 'umurongo-pg'))) {
  spawnSync(process.execPath, ['scripts/pg-local.mjs', 'start'], { stdio: 'ignore' });
}

console.log(`
  Umurongo on your phone (same Wi-Fi as this laptop: ${found.name})

  Web app              ${base}
  Staff sign in        ${base}/staff
  Check-in, hospital   ${base}/c/201
  Check-in, centre     ${base}/c/101
  Basic phone (USSD)   ${base}/dev/ussd
  Waiting-room TV      ${base}/tv
  API health           http://${found.ip}:${API_PORT}/api/health

  Phone cannot open it? Allow Node.js in Windows Firewall (Private networks). See PHONE_TESTING.md.
`);

const env = {
  ...process.env,
  HOST: '0.0.0.0',
  PORT: String(API_PORT),
  PUBLIC_BASE_URL: base,
  CORS_ORIGIN: [`http://localhost:${WEB_PORT}`, base].join(','),
};
const children = [
  spawn('npm run dev:api', { shell: true, stdio: 'inherit', env }),
  spawn(`npm run dev -w @umurongo/web -- --host 0.0.0.0 --port ${WEB_PORT} --strictPort`, { shell: true, stdio: 'inherit', env }),
];
// On Windows killing the shell leaves the servers running, so stop the whole process tree.
const stop = () => children.forEach((c) => (process.platform === 'win32' ? spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }) : c.kill()));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
children.forEach((c) => c.on('exit', (code) => (stop(), process.exit(code ?? 0))));
