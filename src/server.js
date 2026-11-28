import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { AuthManager } from './auth.js';
import { StateDB } from './db.js';
import { MigrationEngine } from './engine.js';
import { GmailClient, QuotaLimiter } from './gmail-client.js';
import { SSEHub } from './sse.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MAILBRIDGE_DATA_DIR || path.join(ROOT_DIR, 'data');
const PORT = Number(process.env.PORT || 3456);

function escapeCsv(val) {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export async function createApp({ dataDir = DATA_DIR, port = PORT } = {}) {
  const db = new StateDB(path.join(dataDir, 'state.sqlite'));
  await db.init();

  const auth = new AuthManager(dataDir, port);
  const sse = new SSEHub();
  const engine = new MigrationEngine({ db, sse });

  // Persistent per-account rate limiters so quota windows & cooldowns carry across runs
  const limiters = {
    source: new QuotaLimiter({ unitsPerSecond: 150, burstUnits: 180 }),
    dest: new QuotaLimiter({ unitsPerSecond: 150, burstUnits: 180 }),
  };

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(express.static(path.join(ROOT_DIR, 'public')));

  const makeClient = (role) => {
    const { gmail, forceRefresh } = auth.getAuthenticatedClientBundle(role);
    return new GmailClient(gmail, role, {
      limiter: limiters[role],
      forceRefresh,
    });
  };

  const getClients = () => ({
    source: makeClient('source'),
    dest: makeClient('dest'),
  });

  // ---- Health & Full State ----
  app.get('/api/status', (_req, res) => {
    res.json({
      auth: auth.getPublicStatus(),
      index: {
        source: db.getAccountStats('source'),
        dest: db.getAccountStats('dest'),
      },
      migration: db.getMigrationSummary(),
      dedupe: db.getDedupeSummary(),
      job: engine.getJobState(),
      settings: db.getSetting('migrationOptions', {
        query: '',
        includeSpamTrash: false,
        labelPrefix: '',
        migrationTagLabel: 'Migrated-Workspace',
        skipDuplicates: true,
        matchMode: 'strict',
        mergeLabelsOnSkipped: false,
        dedupeDestFirst: false,
        concurrency: 3,
      }),
    });
  });

  // ---- Live SSE Stream ----
  app.get('/api/stream', (_req, res) => {
    sse.addClient(res);
  });

  // ---- OAuth Credentials & Connect ----
  app.post('/api/credentials', (req, res) => {
    try {
      const payload = req.body?.credentials ?? req.body;
      const saved = auth.saveCredentials(payload);
      db.logEvent('success', 'auth', `Saved Google OAuth credentials (${saved.type} client).`);
      sse.broadcast('state_changed', { reason: 'credentials_saved' });
      res.json({ ok: true, ...saved });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/auth/start/:account', (req, res) => {
    try {
      const { account } = req.params;
      const url = auth.createAuthUrl(account);
      res.redirect(url);
    } catch (err) {
      res.status(400).send(`
        <html><body style="font-family:system-ui;padding:40px;max-width:600px;margin:auto">
          <h2>Cannot start Google sign-in</h2>
          <p>${String(err.message).replace(/</g, '&lt;')}</p>
          <p><a href="/">Return to MailBridge</a></p>
        </body></html>
      `);
    }
  });

  app.get('/auth/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) {
      return res.redirect(`/?authError=${encodeURIComponent(String(error))}`);
    }
    try {
      const info = await auth.handleCallback(String(code || ''), String(state || ''));
      db.logEvent(
        'success',
        'auth',
        `Connected ${info.account === 'source' ? 'Workspace (Source)' : 'Personal Gmail (Destination)'}: ${info.email} (${info.messagesTotal.toLocaleString()} messages).`
      );
      sse.broadcast('state_changed', { reason: 'account_connected', account: info.account });
      res.redirect(`/?connected=${encodeURIComponent(info.account)}`);
    } catch (err) {
      db.logEvent('error', 'auth', `OAuth connection failed: ${err.message}`);
      res.redirect(`/?authError=${encodeURIComponent(err.message)}`);
    }
  });

  app.post('/api/auth/disconnect/:account', (req, res) => {
    const { account } = req.params;
    if (account !== 'source' && account !== 'dest') {
      return res.status(400).json({ ok: false, error: 'Invalid account role.' });
    }
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Pause the running task before disconnecting an account.' });
    }
    auth.disconnectAccount(account);
    db.logEvent('info', 'auth', `Disconnected ${account} account.`);
    sse.broadcast('state_changed', { reason: 'account_disconnected', account });
    res.json({ ok: true });
  });

  // ---- Indexing ----
  app.post('/api/index', (req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Another task is currently running.' });
    }
    const { account = 'both', forceRefresh = false, includeSpamTrash = false } = req.body || {};

    try {
      const clients = {};
      if (account === 'source' || account === 'both') {
        clients.source = makeClient('source');
      }
      if (account === 'dest' || account === 'both') {
        clients.dest = makeClient('dest');
      }

      res.json({ ok: true, started: true });

      (async () => {
        try {
          if (clients.source) {
            await engine.indexAccount('source', clients.source, { forceRefresh, includeSpamTrash });
          }
          if (clients.dest) {
            await engine.indexAccount('dest', clients.dest, { forceRefresh, includeSpamTrash });
          }
          sse.broadcast('state_changed', { reason: 'index_complete' });
        } catch {
          sse.broadcast('state_changed', { reason: 'index_stopped' });
        }
      })();
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---- Migration ----
  app.post('/api/migrate/start', (req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Another task is currently running.' });
    }
    try {
      const { source, dest } = getClients();
      const opts = {
        query: String(req.body?.query || '').trim(),
        includeSpamTrash: Boolean(req.body?.includeSpamTrash),
        labelPrefix: String(req.body?.labelPrefix || '').trim(),
        migrationTagLabel: String(req.body?.migrationTagLabel ?? 'Migrated-Workspace').trim(),
        skipDuplicates: req.body?.skipDuplicates !== false,
        matchMode: req.body?.matchMode === 'message_id' ? 'message_id' : 'strict',
        mergeLabelsOnSkipped: Boolean(req.body?.mergeLabelsOnSkipped),
        dedupeDestFirst: Boolean(req.body?.dedupeDestFirst),
        reindexBeforeMigrate: req.body?.reindexBeforeMigrate !== false,
        dryRun: Boolean(req.body?.dryRun),
        concurrency: Math.max(1, Math.min(8, Number(req.body?.concurrency || 3))),
      };

      // Save user's options (excluding ephemeral dryRun flag)
      const { dryRun: _d, ...persistable } = opts;
      db.setSetting('migrationOptions', persistable);

      res.json({ ok: true, started: true, dryRun: opts.dryRun });

      (async () => {
        try {
          await engine.runMigration(source, dest, opts);
        } catch {
          // Already logged & broadcast inside engine
        } finally {
          sse.broadcast('state_changed', { reason: 'migration_finished' });
        }
      })();
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/migrate/failed', (_req, res) => {
    res.json({ items: db.getFailedMigrations(500) });
  });

  app.post('/api/migrate/retry-failed', (_req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Wait for or pause the active task first.' });
    }
    db.clearFailedMigrations();
    db.saveNow();
    db.logEvent('info', 'migrate', 'Cleared failed migration records — click Start/Resume to retry them.');
    sse.broadcast('state_changed', { reason: 'failed_cleared' });
    res.json({ ok: true });
  });

  app.post('/api/migrate/reset', (_req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Wait for or pause the active task first.' });
    }
    db.resetMigrationLedger();
    db.saveNow();
    db.logEvent('warn', 'migrate', 'Local migration ledger reset (no emails in Gmail were modified).');
    sse.broadcast('state_changed', { reason: 'ledger_reset' });
    res.json({ ok: true });
  });

  app.get('/api/migrate/export.csv', (_req, res) => {
    const rows = db.getAllMigrationsForExport();
    const header = ['source_id', 'dest_id', 'status', 'subject', 'from', 'size_bytes', 'reason', 'updated_at'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.source_id,
          r.dest_id || '',
          r.status,
          r.subject || '',
          r.from_addr || '',
          r.size_bytes || 0,
          r.reason || '',
          new Date(Number(r.updated_at)).toISOString(),
        ]
          .map(escapeCsv)
          .join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mailbridge-migration-report.csv"');
    res.send(lines.join('\n'));
  });

  // ---- Destination Deduplicator ----
  app.post('/api/dedupe/scan', (req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Another task is currently running.' });
    }
    try {
      const destClient = makeClient('dest');
      const opts = {
        matchMode: req.body?.matchMode === 'message_id' ? 'message_id' : 'strict',
        includeSpamTrash: Boolean(req.body?.includeSpamTrash),
        reindexFirst: req.body?.reindexFirst !== false,
      };
      res.json({ ok: true, started: true });

      (async () => {
        try {
          await engine.scanDestinationDuplicates(destClient, opts);
        } catch {
          // Handled in engine
        } finally {
          sse.broadcast('state_changed', { reason: 'dedupe_scan_finished' });
        }
      })();
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/dedupe/groups', (req, res) => {
    const latestRun = db.getLatestDedupeRunId();
    if (!latestRun) {
      return res.json({ runId: null, summary: db.getDedupeSummary(), groups: [] });
    }
    const status = req.query.status ? String(req.query.status) : null;
    const search = String(req.query.q || '').trim().toLowerCase();
    let groups = db.getDedupeGroups({ runId: latestRun, status, limit: 1000 });
    if (search) {
      groups = groups.filter(
        (g) =>
          (g.subject || '').toLowerCase().includes(search) ||
          (g.fromAddr || '').toLowerCase().includes(search)
      );
    }
    res.json({
      runId: latestRun,
      summary: db.getDedupeSummary(),
      groups,
    });
  });

  app.post('/api/dedupe/execute', (req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Another task is currently running.' });
    }
    try {
      const destClient = makeClient('dest');
      const mergeLabels = req.body?.mergeLabels !== false;
      const groupIds = Array.isArray(req.body?.groupIds) ? req.body.groupIds : null;

      res.json({ ok: true, started: true });

      (async () => {
        try {
          await engine.executeDestinationDedupe(destClient, { mergeLabels, groupIds });
        } catch {
          // Handled in engine
        } finally {
          sse.broadcast('state_changed', { reason: 'dedupe_execute_finished' });
        }
      })();
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/dedupe/undo', (req, res) => {
    if (engine.isBusy()) {
      return res.status(409).json({ ok: false, error: 'Another task is currently running.' });
    }
    try {
      const destClient = makeClient('dest');
      const runId = req.body?.runId || null;

      res.json({ ok: true, started: true });

      (async () => {
        try {
          await engine.undoDestinationDedupe(destClient, { runId });
        } catch {
          // Handled in engine
        } finally {
          sse.broadcast('state_changed', { reason: 'dedupe_undo_finished' });
        }
      })();
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---- Job Control & Logs ----
  app.post('/api/job/cancel', (_req, res) => {
    const requested = engine.requestCancel();
    res.json({ ok: true, cancelling: requested });
  });

  app.get('/api/events', (req, res) => {
    const limit = Math.min(500, Math.max(10, Number(req.query.limit || 150)));
    res.json({ events: db.getEvents(limit) });
  });

  return { app, db, auth, engine, sse };
}

