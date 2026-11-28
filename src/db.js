import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';

/**
 * Local SQLite persistence layer using sql.js (pure WASM SQLite — zero native
 * compilation required across macOS, Windows, and Linux).
 * Writes atomically via temp file + rename so crashes never corrupt state.
 */
export class StateDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
    this._dirty = false;
    this._saveTimer = null;
  }

  async init() {
    const SQL = await initSqlJs();
    if (this.dbPath && this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      if (fs.existsSync(this.dbPath)) {
        const fileBuffer = fs.readFileSync(this.dbPath);
        this.db = new SQL.Database(fileBuffer);
      } else {
        this.db = new SQL.Database();
      }
    } else {
      this.db = new SQL.Database();
    }

    this._createSchema();
    this.saveNow();
    return this;
  }

  _createSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS messages (
        account TEXT NOT NULL,              -- 'source' | 'dest'
        msg_id TEXT NOT NULL,
        thread_id TEXT,
        candidate_key TEXT NOT NULL,
        message_id_header TEXT,
        content_hash TEXT,
        subject TEXT,
        from_addr TEXT,
        to_addr TEXT,
        date_header TEXT,
        internal_date INTEGER,
        size_estimate INTEGER DEFAULT 0,
        attachment_count INTEGER DEFAULT 0,
        label_ids_json TEXT DEFAULT '[]',
        is_draft INTEGER DEFAULT 0,
        is_trash INTEGER DEFAULT 0,
        is_spam INTEGER DEFAULT 0,
        indexed_at INTEGER NOT NULL,
        PRIMARY KEY (account, msg_id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_account_key
        ON messages(account, candidate_key);

      CREATE INDEX IF NOT EXISTS idx_messages_account_hash
        ON messages(account, content_hash);

      CREATE TABLE IF NOT EXISTS migrations (
        source_id TEXT PRIMARY KEY,
        dest_id TEXT,
        candidate_key TEXT,
        content_hash TEXT,
        status TEXT NOT NULL,               -- 'migrated' | 'skipped_duplicate' | 'skipped_draft' | 'failed'
        reason TEXT,
        subject TEXT,
        from_addr TEXT,
        size_bytes INTEGER DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_migrations_status
        ON migrations(status);

      CREATE TABLE IF NOT EXISTS dedupe_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        group_key TEXT NOT NULL,
        content_hash TEXT,
        match_mode TEXT NOT NULL,           -- 'strict' | 'message_id'
        subject TEXT,
        from_addr TEXT,
        date_header TEXT,
        attachment_count INTEGER DEFAULT 0,
        total_copies INTEGER NOT NULL,
        keeper_id TEXT NOT NULL,
        keeper_labels_json TEXT DEFAULT '[]',
        duplicate_ids_json TEXT NOT NULL,
        duplicate_details_json TEXT DEFAULT '[]',
        labels_to_merge_json TEXT DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'cleaned' | 'restored' | 'failed'
        error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dedupe_run_status
        ON dedupe_groups(run_id, status);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,                -- 'info' | 'success' | 'warn' | 'error'
        category TEXT NOT NULL,             -- 'auth' | 'index' | 'migrate' | 'dedupe' | 'system'
        message TEXT NOT NULL,
        meta_json TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
  }

  scheduleSave() {
    if (!this.dbPath || this.dbPath === ':memory:') return;
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 800);
  }

  saveNow() {
    if (!this.db || !this.dbPath || this.dbPath === ':memory:') return;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    const data = this.db.export();
    const buf = Buffer.from(data);
    const tmpPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    try {
      fs.renameSync(tmpPath, this.dbPath);
    } catch (err) {
      if (err && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        fs.writeFileSync(this.dbPath, buf, { mode: 0o600 });
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      } else {
        throw err;
      }
    }
    this._dirty = false;
  }

  close() {
    this.saveNow();
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  _all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  _get(sql, params = []) {
    const rows = this._all(sql, params);
    return rows[0] || null;
  }

  _run(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    stmt.step();
    stmt.free();
    this.scheduleSave();
  }

  // ---- Settings ----
  getSetting(key, fallback = null) {
    const row = this._get('SELECT value_json FROM settings WHERE key = ?', [key]);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return fallback;
    }
  }

  setSetting(key, value) {
    this._run(
      'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
      [key, JSON.stringify(value)]
    );
  }

  // ---- Message Index ----
  clearAccountIndex(account) {
    this._run('DELETE FROM messages WHERE account = ?', [account]);
  }

  upsertMessage(msg) {
    const labels = msg.labelIds || [];
    this._run(
      `INSERT INTO messages (
        account, msg_id, thread_id, candidate_key, message_id_header,
        content_hash, subject, from_addr, to_addr, date_header,
        internal_date, size_estimate, attachment_count, label_ids_json,
        is_draft, is_trash, is_spam, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, msg_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        candidate_key = excluded.candidate_key,
        message_id_header = excluded.message_id_header,
        content_hash = COALESCE(excluded.content_hash, messages.content_hash),
        subject = excluded.subject,
        from_addr = excluded.from_addr,
        to_addr = excluded.to_addr,
        date_header = excluded.date_header,
        internal_date = excluded.internal_date,
        size_estimate = excluded.size_estimate,
        attachment_count = CASE WHEN excluded.attachment_count > 0 THEN excluded.attachment_count ELSE messages.attachment_count END,
        label_ids_json = excluded.label_ids_json,
        is_draft = excluded.is_draft,
        is_trash = excluded.is_trash,
        is_spam = excluded.is_spam,
        indexed_at = excluded.indexed_at`,
      [
        msg.account,
        msg.msgId,
        msg.threadId || null,
        msg.candidateKey,
        msg.messageIdHeader || null,
        msg.contentHash || null,
        msg.subject || '',
        msg.fromAddr || '',
        msg.toAddr || '',
        msg.dateHeader || '',
        Number(msg.internalDate || 0),
        Number(msg.sizeEstimate || 0),
        Number(msg.attachmentCount || 0),
        JSON.stringify(labels),
        labels.includes('DRAFT') ? 1 : 0,
        labels.includes('TRASH') ? 1 : 0,
        labels.includes('SPAM') ? 1 : 0,
        Date.now(),
      ]
    );
  }

  updateMessageContentHash(account, msgId, contentHash, attachmentCount = 0) {
    this._run(
      'UPDATE messages SET content_hash = ?, attachment_count = ? WHERE account = ? AND msg_id = ?',
      [contentHash, Number(attachmentCount || 0), account, msgId]
    );
  }

  markMessageTrashed(account, msgId) {
    const row = this._get(
      'SELECT label_ids_json FROM messages WHERE account = ? AND msg_id = ?',
      [account, msgId]
    );
    if (!row) return;
    let labels = [];
    try {
      labels = JSON.parse(row.label_ids_json || '[]');
    } catch {
      labels = [];
    }
    const next = Array.from(new Set([...labels.filter((l) => l !== 'INBOX'), 'TRASH']));
    this._run(
      'UPDATE messages SET is_trash = 1, label_ids_json = ? WHERE account = ? AND msg_id = ?',
      [JSON.stringify(next), account, msgId]
    );
  }

  markMessageUntrashed(account, msgId) {
    const row = this._get(
      'SELECT label_ids_json FROM messages WHERE account = ? AND msg_id = ?',
      [account, msgId]
    );
    if (!row) return;
    let labels = [];
    try {
      labels = JSON.parse(row.label_ids_json || '[]');
    } catch {
      labels = [];
    }
    const next = labels.filter((l) => l !== 'TRASH');
    this._run(
      'UPDATE messages SET is_trash = 0, label_ids_json = ? WHERE account = ? AND msg_id = ?',
      [JSON.stringify(next), account, msgId]
    );
  }

  updateMessageLabels(account, msgId, labelIds) {
    this._run(
      'UPDATE messages SET label_ids_json = ?, is_trash = ?, is_spam = ? WHERE account = ? AND msg_id = ?',
      [
        JSON.stringify(labelIds),
        labelIds.includes('TRASH') ? 1 : 0,
        labelIds.includes('SPAM') ? 1 : 0,
        account,
        msgId,
      ]
    );
  }

  getIndexedMessageIds(account) {
    const rows = this._all('SELECT msg_id FROM messages WHERE account = ?', [account]);
    return new Set(rows.map((r) => r.msg_id));
  }

  getAccountStats(account) {
    const row = this._get(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(size_estimate), 0) AS totalBytes,
        SUM(CASE WHEN is_draft = 1 THEN 1 ELSE 0 END) AS drafts,
        SUM(CASE WHEN is_trash = 1 THEN 1 ELSE 0 END) AS trashed,
        SUM(CASE WHEN is_spam = 1 THEN 1 ELSE 0 END) AS spam,
        MAX(indexed_at) AS lastIndexedAt
      FROM messages WHERE account = ?`,
      [account]
    );
    return {
      total: Number(row?.total || 0),
      totalBytes: Number(row?.totalBytes || 0),
      drafts: Number(row?.drafts || 0),
      trashed: Number(row?.trashed || 0),
      spam: Number(row?.spam || 0),
      lastIndexedAt: row?.lastIndexedAt ? Number(row.lastIndexedAt) : null,
    };
  }

  getMessagesByAccount(account, { includeTrash = false, includeSpam = false, includeDrafts = false } = {}) {
    const clauses = ['account = ?'];
    if (!includeTrash) clauses.push('is_trash = 0');
    if (!includeSpam) clauses.push('is_spam = 0');
    if (!includeDrafts) clauses.push('is_draft = 0');
    const rows = this._all(
      `SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY internal_date ASC`,
      [account]
    );
    return rows.map(this._hydrateMessage);
  }

  findDestByCandidateKey(candidateKey, { includeTrash = false, includeSpam = false } = {}) {
    const clauses = ['account = ?', 'candidate_key = ?', 'is_draft = 0'];
    if (!includeTrash) clauses.push('is_trash = 0');
    if (!includeSpam) clauses.push('is_spam = 0');
    return this._all(
      `SELECT * FROM messages WHERE ${clauses.join(' AND ')}`,
      ['dest', candidateKey]
    ).map(this._hydrateMessage);
  }

  findDestByContentHash(contentHash, { includeTrash = false, includeSpam = false } = {}) {
    if (!contentHash) return [];
    const clauses = ['account = ?', 'content_hash = ?', 'is_draft = 0'];
    if (!includeTrash) clauses.push('is_trash = 0');
    if (!includeSpam) clauses.push('is_spam = 0');
    return this._all(
      `SELECT * FROM messages WHERE ${clauses.join(' AND ')}`,
      ['dest', contentHash]
    ).map(this._hydrateMessage);
  }

  getCandidateDuplicateGroups(account, { includeTrash = false, includeSpam = false } = {}) {
    const clauses = ['account = ?', 'is_draft = 0'];
    if (!includeTrash) clauses.push('is_trash = 0');
    if (!includeSpam) clauses.push('is_spam = 0');

    const dupKeys = this._all(
      `SELECT candidate_key, COUNT(*) AS cnt
       FROM messages
       WHERE ${clauses.join(' AND ')}
       GROUP BY candidate_key
       HAVING COUNT(*) > 1
       ORDER BY cnt DESC`,
      [account]
    );

    const groups = [];
    for (const row of dupKeys) {
      const msgs = this._all(
        `SELECT * FROM messages WHERE ${clauses.join(' AND ')} AND candidate_key = ? ORDER BY internal_date ASC`,
        [account, row.candidate_key]
      ).map(this._hydrateMessage);
      if (msgs.length > 1) {
        groups.push({ candidateKey: row.candidate_key, messages: msgs });
      }
    }
    return groups;
  }

  _hydrateMessage(row) {
    let labelIds = [];
    try {
      labelIds = JSON.parse(row.label_ids_json || '[]');
    } catch {
      labelIds = [];
    }
    return {
      account: row.account,
      id: row.msg_id,
      threadId: row.thread_id,
      candidateKey: row.candidate_key,
      messageIdHeader: row.message_id_header,
      contentHash: row.content_hash,
      subject: row.subject || '(No subject)',
      fromAddr: row.from_addr || '',
      toAddr: row.to_addr || '',
      dateHeader: row.date_header || '',
      internalDate: Number(row.internal_date || 0),
      sizeEstimate: Number(row.size_estimate || 0),
      attachmentCount: Number(row.attachment_count || 0),
      labelIds,
      isDraft: Boolean(row.is_draft),
      isTrash: Boolean(row.is_trash),
      isSpam: Boolean(row.is_spam),
    };
  }

  // ---- Migration Ledger ----
  recordMigration(entry) {
    this._run(
      `INSERT INTO migrations (
        source_id, dest_id, candidate_key, content_hash, status,
        reason, subject, from_addr, size_bytes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        dest_id = COALESCE(excluded.dest_id, migrations.dest_id),
        candidate_key = COALESCE(excluded.candidate_key, migrations.candidate_key),
        content_hash = COALESCE(excluded.content_hash, migrations.content_hash),
        status = excluded.status,
        reason = excluded.reason,
        subject = excluded.subject,
        from_addr = excluded.from_addr,
        size_bytes = excluded.size_bytes,
        updated_at = excluded.updated_at`,
      [
        entry.sourceId,
        entry.destId || null,
        entry.candidateKey || null,
        entry.contentHash || null,
        entry.status,
        entry.reason || null,
        entry.subject || '',
        entry.fromAddr || '',
        Number(entry.sizeBytes || 0),
        Date.now(),
      ]
    );
  }

  getMigrationRecord(sourceId) {
    return this._get('SELECT * FROM migrations WHERE source_id = ?', [sourceId]);
  }

  getMigrationSummary() {
    const rows = this._all(
      'SELECT status, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM migrations GROUP BY status'
    );
    const summary = {
      migrated: 0,
      skipped_duplicate: 0,
      skipped_draft: 0,
      failed: 0,
      migratedBytes: 0,
    };
    for (const r of rows) {
      summary[r.status] = Number(r.cnt || 0);
      if (r.status === 'migrated') summary.migratedBytes = Number(r.bytes || 0);
    }
    return summary;
  }

  getFailedMigrations(limit = 200) {
    return this._all(
      'SELECT * FROM migrations WHERE status = ? ORDER BY updated_at DESC LIMIT ?',
      ['failed', limit]
    );
  }

  clearFailedMigrations() {
    this._run('DELETE FROM migrations WHERE status = ?', ['failed']);
  }

  resetMigrationLedger() {
    this._run('DELETE FROM migrations');
  }

  getAllMigrationsForExport() {
    return this._all('SELECT * FROM migrations ORDER BY updated_at DESC');
  }

  // ---- Deduplication Groups ----
  clearPendingDedupeGroups() {
    this._run('DELETE FROM dedupe_groups WHERE status = ?', ['pending']);
  }

  insertDedupeGroup(group) {
    this._run(
      `INSERT INTO dedupe_groups (
        run_id, group_key, content_hash, match_mode, subject, from_addr,
        date_header, attachment_count, total_copies, keeper_id,
        keeper_labels_json, duplicate_ids_json, duplicate_details_json,
        labels_to_merge_json, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [
        group.runId,
        group.groupKey,
        group.contentHash || null,
        group.matchMode,
        group.subject || '(No subject)',
        group.fromAddr || '',
        group.dateHeader || '',
        Number(group.attachmentCount || 0),
        Number(group.totalCopies),
        group.keeperId,
        JSON.stringify(group.keeperLabels || []),
        JSON.stringify(group.duplicateIds || []),
        JSON.stringify(group.duplicateDetails || []),
        JSON.stringify(group.labelsToMerge || []),
        Date.now(),
      ]
    );
  }

  getDedupeGroups({ status = null, runId = null, limit = 500 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (runId) {
      clauses.push('run_id = ?');
      params.push(runId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return this._all(
      `SELECT * FROM dedupe_groups ${where} ORDER BY total_copies DESC, id ASC LIMIT ?`,
      params
    ).map(this._hydrateDedupeGroup);
  }

  getLatestDedupeRunId() {
    const row = this._get('SELECT run_id FROM dedupe_groups ORDER BY id DESC LIMIT 1');
    return row?.run_id || null;
  }

  getDedupeSummary() {
    const latestRun = this.getLatestDedupeRunId();
    if (!latestRun) {
      return {
        runId: null,
        pendingGroups: 0,
        pendingRemovals: 0,
        cleanedGroups: 0,
        cleanedRemovals: 0,
        restoredGroups: 0,
        failedGroups: 0,
      };
    }
    const rows = this._all(
      'SELECT status, COUNT(*) AS groups, COALESCE(SUM(total_copies - 1), 0) AS removals FROM dedupe_groups WHERE run_id = ? GROUP BY status',
      [latestRun]
    );
    const out = {
      runId: latestRun,
      pendingGroups: 0,
      pendingRemovals: 0,
      cleanedGroups: 0,
      cleanedRemovals: 0,
      restoredGroups: 0,
      failedGroups: 0,
    };
    for (const r of rows) {
      if (r.status === 'pending') {
        out.pendingGroups = Number(r.groups);
        out.pendingRemovals = Number(r.removals);
      } else if (r.status === 'cleaned') {
        out.cleanedGroups = Number(r.groups);
        out.cleanedRemovals = Number(r.removals);
      } else if (r.status === 'restored') {
        out.restoredGroups = Number(r.groups);
      } else if (r.status === 'failed') {
        out.failedGroups = Number(r.groups);
      }
    }
    return out;
  }

  updateDedupeGroupStatus(id, status, error = null) {
    this._run(
      'UPDATE dedupe_groups SET status = ?, error = ?, updated_at = ? WHERE id = ?',
      [status, error, Date.now(), id]
    );
  }

  _hydrateDedupeGroup(row) {
    const safeJson = (s, fb) => {
      try {
        return JSON.parse(s);
      } catch {
        return fb;
      }
    };
    return {
      id: row.id,
      runId: row.run_id,
      groupKey: row.group_key,
      contentHash: row.content_hash,
      matchMode: row.match_mode,
      subject: row.subject,
      fromAddr: row.from_addr,
      dateHeader: row.date_header,
      attachmentCount: Number(row.attachment_count || 0),
      totalCopies: Number(row.total_copies),
      keeperId: row.keeper_id,
      keeperLabels: safeJson(row.keeper_labels_json, []),
      duplicateIds: safeJson(row.duplicate_ids_json, []),
      duplicateDetails: safeJson(row.duplicate_details_json, []),
      labelsToMerge: safeJson(row.labels_to_merge_json, []),
      status: row.status,
      error: row.error,
      updatedAt: Number(row.updated_at || 0),
    };
  }

  // ---- Activity Events ----
  logEvent(level, category, message, meta = null) {
    const ts = Date.now();
    this._run(
      'INSERT INTO events (ts, level, category, message, meta_json) VALUES (?, ?, ?, ?, ?)',
      [ts, level, category, message, meta ? JSON.stringify(meta) : null]
    );
    // Cap log table to most recent 2,000 events
    this._run(
      'DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 2000)'
    );
    return { ts, level, category, message, meta };
  }

  getEvents(limit = 200) {
    return this._all('SELECT * FROM events ORDER BY id DESC LIMIT ?', [limit]).map((r) => ({
      id: r.id,
      ts: Number(r.ts),
      level: r.level,
      category: r.category,
      message: r.message,
      meta: r.meta_json ? JSON.parse(r.meta_json) : null,
    }));
  }
}
