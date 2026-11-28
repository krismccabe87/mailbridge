#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MAILBRIDGE_DATA_DIR || path.join(ROOT_DIR, 'data');
const PORT = Number(process.env.PORT || 3456);

const { app, db } = await createApp({ dataDir: DATA_DIR, port: PORT });

function listenOn(host, { optional = false } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', (err) => {
      if (optional && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EADDRINUSE'].includes(err.code)) {
        resolve(null);
      } else {
        reject(err);
      }
    });
    server.listen(PORT, host, () => resolve(server));
  });
}

let servers = [];
try {
  // Bind IPv4 loopback first (required) and IPv6 loopback second (optional) so
  // http://localhost:<PORT> works regardless of whether the browser resolves
  // localhost to 127.0.0.1 or ::1, while staying strictly private to this machine.
  const v4 = await listenOn('127.0.0.1', { optional: false });
  const v6 = await listenOn('::1', { optional: true });
  servers = [v4, v6].filter(Boolean);

  const bound = [v4 ? '127.0.0.1' : null, v6 ? '::1' : null].filter(Boolean).join(' & ');
  console.log(`\n  MailBridge (Workspace -> Personal Gmail Migrator & Deduplicator)`);
  console.log(`  Open in browser: http://localhost:${PORT}`);
  console.log(`  Direct IPv4 URL: http://127.0.0.1:${PORT}`);
  console.log(`  Listening strictly on local loopback (${bound}) — private to this machine\n`);
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Error: Port ${PORT} is already in use.`);
    console.error(`  Try running on another port: PORT=3457 npm start\n`);
  } else {
    console.error(`\n  Failed to start MailBridge server:`, err);
  }
  db.close();
  process.exit(1);
}

const shutdown = () => {
  console.log('\nShutting down MailBridge and saving local state...');
  db.close();
  Promise.all(servers.map((s) => new Promise((r) => s.close(() => r())))).finally(() =>
    process.exit(0)
  );
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
