import crypto from 'node:crypto';
import {
  MIGRATABLE_SYSTEM_LABELS,
  SYSTEM_LABELS,
  computeCanonicalFingerprint,
  computeLabelsToMerge,
  pickKeeper,
} from './fingerprint.js';
import { mapWithConcurrency } from './gmail-client.js';

/**
 * Simple per-key async mutex to prevent concurrent workers from racing when
 * two identical messages share the same candidateKey in the source mailbox.
 */
class KeyedLock {
  constructor() {
    this.chains = new Map();
  }

  async run(key, fn) {
    const prev = this.chains.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const combined = prev.then(() => next);
    this.chains.set(key, combined);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === combined) {
        this.chains.delete(key);
      }
    }
  }
}

export class MigrationEngine {
  constructor({ db, sse = null }) {
    this.db = db;
    this.sse = sse;
    this.activeJob = null;
    this.abortController = null;
  }

  isBusy() {
    return Boolean(this.activeJob);
  }

  getJobState() {
    return this.activeJob;
  }

  requestCancel() {
    if (!this.activeJob || !this.abortController) return false;
    this.activeJob.cancelling = true;
    this.abortController.abort();
    this._emit('job', this.activeJob);
    this._log('warn', this.activeJob.type, 'Pause / stop requested — finishing in-flight requests…');
    return true;
  }

  _startJob(type, label) {
    if (this.activeJob) {
      throw new Error(`Another task ("${this.activeJob.label}") is already running.`);
    }
    this.abortController = new AbortController();
    this.activeJob = {
      id: crypto.randomBytes(6).toString('hex'),
      type,
      label,
      phase: 'starting',
      status: 'running',
      cancelling: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      done: 0,
      total: 0,
      stats: {},
      error: null,
    };
    this._emit('job', this.activeJob);
    return this.abortController.signal;
  }

  _updateJob(patch) {
    if (!this.activeJob) return;
    Object.assign(this.activeJob, patch, { updatedAt: Date.now() });
    this._emit('job', this.activeJob);
  }

  _finishJob(status, error = null, summary = null) {
    if (!this.activeJob) return null;
    try {
      this.abortController?.abort();
    } catch {
      // ignore
    }
    const finished = {
      ...this.activeJob,
      status,
      error: error ? String(error.message || error) : null,
      summary: summary || null,
      finishedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.activeJob = null;
    this.abortController = null;
    this.db.saveNow();
    this._emit('job', finished);
    return finished;
  }

  _attachCooldown(client) {
    client?.setCooldownHandler?.(({ account, delayMs, unitsPerSecond }) => {
      const secs = Math.max(1, Math.round(delayMs / 1000));
      const msg = `Gmail API quota cooldown on ${account} — pausing ${secs}s before resuming at ${unitsPerSecond} units/s…`;
      this._log('warn', this.activeJob?.type || 'system', msg);
      this._updateJob({ cooldownMessage: msg });
    });
  }

  _emit(event, payload) {
    this.sse?.broadcast(event, payload);
  }

  _log(level, category, message, meta = null) {
    const entry = this.db.logEvent(level, category, message, meta);
    this._emit('log', entry);
    return entry;
  }

  /**
   * Indexes all messages in either 'source' or 'dest' into local SQLite.
   * Incremental by default (skips messages already indexed unless forceRefresh=true).
   */
  async indexAccount(account, client, {
    query = '',
    includeSpamTrash = false,
    forceRefresh = false,
    concurrency = 5,
    signal = null,
    manageJob = true,
  } = {}) {
    const ownSignal = manageJob
      ? this._startJob('index', `Indexing ${account === 'source' ? 'Workspace (Source)' : 'Personal Gmail (Destination)'}`)
      : signal;
    this._attachCooldown(client);

    try {
      this._updateJob({ phase: `listing_${account}`, done: 0, total: 0, cooldownMessage: null });
      this._log(
        'info',
        'index',
        `Listing messages in ${account === 'source' ? 'Workspace (Source)' : 'Personal Gmail (Destination)'}${query ? ` (filter: ${query})` : ''}…`
      );

      if (forceRefresh) {
        this.db.clearAccountIndex(account);
      }

      const allIds = await client.listMessageIds({
        query,
        includeSpamTrash,
        signal: ownSignal,
        onPage: ({ fetched }) => {
          this._updateJob({
            phase: `listing_${account}`,
            done: fetched,
            total: 0,
            cooldownMessage: null,
          });
        },
      });

      const existingIds = forceRefresh ? new Set() : this.db.getIndexedMessageIds(account);
      const missingIds = allIds.filter((id) => !existingIds.has(id));

      this._log(
        'info',
        'index',
        `Found ${allIds.length.toLocaleString()} messages in ${account} (${existingIds.size.toLocaleString()} cached, ${missingIds.length.toLocaleString()} to fetch).`
      );

      let done = 0;
      const total = missingIds.length;
      this._updateJob({ phase: `indexing_${account}`, done: 0, total, cooldownMessage: null });

      if (missingIds.length > 0) {
        await mapWithConcurrency(
          missingIds,
          concurrency,
          async (msgId, _idx, workerSignal) => {
            const meta = await client.getMessageMetadata(msgId, workerSignal);
            this.db.upsertMessage({ account, ...meta });
            done += 1;
            if (done % 200 === 0) {
              this.db.saveNow();
            }
            if (done % 10 === 0 || done === total) {
              this._updateJob({ phase: `indexing_${account}`, done, total, cooldownMessage: null });
            }
          },
          ownSignal
        );
      }

      this.db.saveNow();
      const stats = this.db.getAccountStats(account);
      const summaryText = `Finished indexing ${account === 'source' ? 'Workspace (Source)' : 'Personal Gmail (Destination)'}: ${stats.total.toLocaleString()} messages indexed.`;
      this._log('success', 'index', summaryText);

      if (manageJob) this._finishJob('completed', null, summaryText);
      return { totalListed: allIds.length, matchedIds: allIds, newlyIndexed: missingIds.length, stats };
    } catch (err) {
      const cancelled = err?.message === 'ABORTED';
      this._log(
        cancelled ? 'warn' : 'error',
        'index',
        cancelled ? `Indexing ${account} paused.` : `Indexing ${account} failed: ${err.message}`
      );
      if (manageJob) this._finishJob(cancelled ? 'paused' : 'failed', cancelled ? null : err);
      throw err;
    }
  }

  /**
   * Computes and caches canonical content + attachment hash for a message if missing.
   */
  async _ensureContentHash(account, client, msg, signal) {
    if (msg.contentHash) {
      return {
        contentHash: msg.contentHash,
        attachmentCount: msg.attachmentCount || 0,
        rawBuffer: null,
      };
    }
    const raw = await client.getMessageRaw(msg.id, signal);
    const fp = await computeCanonicalFingerprint(raw.rawBuffer);
    this.db.updateMessageContentHash(account, msg.id, fp.contentHash, fp.attachmentCount);
    msg.contentHash = fp.contentHash;
    msg.attachmentCount = fp.attachmentCount;
    return {
      contentHash: fp.contentHash,
      attachmentCount: fp.attachmentCount,
      rawBuffer: raw.rawBuffer,
      fingerprint: fp,
    };
  }

  /**
   * Scans the Destination account for duplicate emails (leaving 1 keeper per
   * verified identical group) and saves an inspectable preview in SQLite.
   */
  async scanDestinationDuplicates(destClient, {
    matchMode = 'strict',
    includeSpamTrash = false,
    reindexFirst = true,
    concurrency = 6,
    signal = null,
    manageJob = true,
  } = {}) {
    const ownSignal = manageJob
      ? this._startJob('dedupe_scan', 'Scanning Destination for Duplicates')
      : signal;

    try {
      if (reindexFirst) {
        await this.indexAccount('dest', destClient, {
          includeSpamTrash,
          concurrency: 8,
          signal: ownSignal,
          manageJob: false,
        });
      }

      this._updateJob({ phase: 'loading_labels', done: 0, total: 0 });
      const labels = await destClient.listLabels(ownSignal);
      const labelNameById = new Map(labels.map((l) => [l.id, l.name]));

      const candidateGroups = this.db.getCandidateDuplicateGroups('dest', {
        includeTrash: includeSpamTrash,
        includeSpam: includeSpamTrash,
      });

      this._log(
        'info',
        'dedupe',
        `Found ${candidateGroups.length.toLocaleString()} candidate duplicate group(s) in destination. Mode: ${matchMode === 'strict' ? 'Strict (Content + Attachments SHA-256)' : 'Message-ID Only'}.`
      );

      this.db.clearPendingDedupeGroups();
      const runId = `dedupe-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

      let processed = 0;
      let verifiedGroups = 0;
      let totalRemovals = 0;
      let falsePositivesAvoided = 0;
      const total = candidateGroups.length;
      this._updateJob({
        phase: 'verifying_duplicates',
        done: 0,
        total,
        stats: { verifiedGroups: 0, totalRemovals: 0, falsePositivesAvoided: 0 },
      });

      for (const group of candidateGroups) {
        if (ownSignal?.aborted) throw new Error('ABORTED');

        let verifiedClusters = [];
        if (matchMode === 'strict') {
          // Download raw MIME (only if hash isn't cached yet) and partition by canonical content+attachment hash
          await mapWithConcurrency(
            group.messages,
            concurrency,
            async (msg) => {
              await this._ensureContentHash('dest', destClient, msg, ownSignal);
            },
            ownSignal
          );

          const byHash = new Map();
          for (const msg of group.messages) {
            const key = msg.contentHash;
            if (!byHash.has(key)) byHash.set(key, []);
            byHash.get(key).push(msg);
          }

          for (const [hash, cluster] of byHash.entries()) {
            if (cluster.length >= 2) {
              verifiedClusters.push({ contentHash: hash, messages: cluster });
            } else {
              falsePositivesAvoided += 1;
            }
          }
        } else {
          verifiedClusters.push({ contentHash: null, messages: group.messages });
        }

        for (const cluster of verifiedClusters) {
          const keeper = pickKeeper(cluster.messages);
          const duplicates = cluster.messages.filter((m) => m.id !== keeper.id);
          const labelsToMerge = computeLabelsToMerge(keeper, duplicates);

          this.db.insertDedupeGroup({
            runId,
            groupKey: group.candidateKey,
            contentHash: cluster.contentHash,
            matchMode,
            subject: keeper.subject,
            fromAddr: keeper.fromAddr,
            dateHeader: keeper.dateHeader,
            attachmentCount: keeper.attachmentCount || 0,
            totalCopies: cluster.messages.length,
            keeperId: keeper.id,
            keeperLabels: keeper.labelIds.map((id) => ({
              id,
              name: labelNameById.get(id) || id,
            })),
            duplicateIds: duplicates.map((d) => d.id),
            duplicateDetails: duplicates.map((d) => ({
              id: d.id,
              internalDate: d.internalDate,
              sizeEstimate: d.sizeEstimate,
              labels: d.labelIds.map((id) => ({
                id,
                name: labelNameById.get(id) || id,
              })),
            })),
            labelsToMerge: labelsToMerge.map((id) => ({
              id,
              name: labelNameById.get(id) || id,
            })),
          });

          verifiedGroups += 1;
          totalRemovals += duplicates.length;
        }

        processed += 1;
        if (processed % 5 === 0 || processed === total) {
          this._updateJob({
            phase: 'verifying_duplicates',
            done: processed,
            total,
            stats: { verifiedGroups, totalRemovals, falsePositivesAvoided },
          });
        }
      }

      this.db.saveNow();
      const summaryText = `Duplicate scan complete: ${verifiedGroups.toLocaleString()} verified duplicate group(s) found (${totalRemovals.toLocaleString()} extra email(s) can be moved to Trash, keeping 1 copy of each).${falsePositivesAvoided ? ` ${falsePositivesAvoided} non-identical collision(s) safely ignored.` : ''}`;
      this._log('success', 'dedupe', summaryText);

      const summary = this.db.getDedupeSummary();
      if (manageJob) this._finishJob('completed', null, summaryText);
      return { runId, verifiedGroups, totalRemovals, falsePositivesAvoided, summary };
    } catch (err) {
      const cancelled = err?.message === 'ABORTED';
      this._log(
        cancelled ? 'warn' : 'error',
        'dedupe',
        cancelled ? 'Duplicate scan paused.' : `Duplicate scan failed: ${err.message}`
      );
      if (manageJob) this._finishJob(cancelled ? 'paused' : 'failed', cancelled ? null : err);
      throw err;
    }
  }

  /**
   * Executes destination duplicate cleanup: merges missing labels onto the 1
   * keeper copy (optional, default ON) and moves the N-1 extra copies to Trash.
   */
  async executeDestinationDedupe(destClient, {
    mergeLabels = true,
    groupIds = null,
    concurrency = 4,
    signal = null,
    manageJob = true,
  } = {}) {
    const ownSignal = manageJob
      ? this._startJob('dedupe_execute', 'Removing Destination Duplicates (Move to Trash)')
      : signal;

    try {
      let groups = this.db.getDedupeGroups({ status: 'pending', limit: 100000 });
      if (Array.isArray(groupIds) && groupIds.length > 0) {
        const allow = new Set(groupIds.map(Number));
        groups = groups.filter((g) => allow.has(Number(g.id)));
      }

      if (groups.length === 0) {
        this._log('info', 'dedupe', 'No pending duplicate groups to clean.');
        if (manageJob) this._finishJob('completed');
        return { cleanedGroups: 0, trashedCount: 0, labelsMerged: 0, failedGroups: 0 };
      }

      this._log(
        'info',
        'dedupe',
        `Cleaning ${groups.length.toLocaleString()} duplicate group(s) (moving extras to Trash, keeping 1 copy per group)…`
      );

      let done = 0;
      let cleanedGroups = 0;
      let trashedCount = 0;
      let labelsMerged = 0;
      let failedGroups = 0;
      const total = groups.length;

      this._updateJob({
        phase: 'cleaning_duplicates',
        done: 0,
        total,
        stats: { cleanedGroups: 0, trashedCount: 0, labelsMerged: 0, failedGroups: 0 },
      });

      await mapWithConcurrency(
        groups,
        concurrency,
        async (group) => {
          try {
            // 1. Merge user labels & STARRED/IMPORTANT onto keeper before trashing extras
            const mergeIds = (group.labelsToMerge || []).map((l) => (typeof l === 'string' ? l : l.id));
            if (mergeLabels && mergeIds.length > 0) {
              await destClient.modifyMessageLabels(
                group.keeperId,
                { addLabelIds: mergeIds },
                ownSignal
              );
              const existingKeeperIds = (group.keeperLabels || []).map((l) =>
                typeof l === 'string' ? l : l.id
              );
              this.db.updateMessageLabels(
                'dest',
                group.keeperId,
                Array.from(new Set([...existingKeeperIds, ...mergeIds]))
              );
              labelsMerged += mergeIds.length;
            }

            // 2. Move the N-1 extra copies to Trash (30-day undo safety net)
            for (const dupId of group.duplicateIds) {
              if (ownSignal?.aborted) throw new Error('ABORTED');
              await destClient.trashMessage(dupId, ownSignal);
              this.db.markMessageTrashed('dest', dupId);
              trashedCount += 1;
            }

            this.db.updateDedupeGroupStatus(group.id, 'cleaned', null);
            cleanedGroups += 1;
          } catch (err) {
            if (err?.message === 'ABORTED') throw err;
            failedGroups += 1;
            this.db.updateDedupeGroupStatus(group.id, 'failed', err.message);
            this._log('error', 'dedupe', `Failed cleaning group "${group.subject}": ${err.message}`);
          } finally {
            done += 1;
            if (done % 5 === 0 || done === total) {
              this._updateJob({
                phase: 'cleaning_duplicates',
                done,
                total,
                stats: { cleanedGroups, trashedCount, labelsMerged, failedGroups },
              });
            }
          }
        },
        ownSignal
      );

      this.db.saveNow();
      const summaryText = `Deduplication finished: ${trashedCount.toLocaleString()} duplicate email(s) moved to Trash across ${cleanedGroups.toLocaleString()} group(s). ${labelsMerged} label(s) preserved onto keepers.`;
      this._log('success', 'dedupe', summaryText);

      if (manageJob) this._finishJob('completed', null, summaryText);
      return { cleanedGroups, trashedCount, labelsMerged, failedGroups };
    } catch (err) {
      const cancelled = err?.message === 'ABORTED';
      this._log(
        cancelled ? 'warn' : 'error',
        'dedupe',
        cancelled ? 'Duplicate cleanup paused.' : `Duplicate cleanup failed: ${err.message}`
      );
      if (manageJob) this._finishJob(cancelled ? 'paused' : 'failed', cancelled ? null : err);
      throw err;
    }
  }

  /**
   * Restores previously trashed duplicates from Gmail Trash (Undo safety net).
   */
  async undoDestinationDedupe(destClient, { runId = null, concurrency = 4 } = {}) {
    const signal = this._startJob('dedupe_undo', 'Restoring Trashed Duplicates from Trash');
    try {
      const targetRun = runId || this.db.getLatestDedupeRunId();
      if (!targetRun) {
        this._finishJob('completed');
        return { restoredGroups: 0, restoredMessages: 0 };
      }

      const groups = this.db.getDedupeGroups({ status: 'cleaned', runId: targetRun, limit: 100000 });
      let done = 0;
      let restoredGroups = 0;
      let restoredMessages = 0;
      const total = groups.length;

      this._updateJob({
        phase: 'restoring_duplicates',
        done: 0,
        total,
        stats: { restoredGroups: 0, restoredMessages: 0 },
      });

      await mapWithConcurrency(
        groups,
        concurrency,
        async (group) => {
          for (const dupId of group.duplicateIds) {
            if (signal.aborted) throw new Error('ABORTED');
            await destClient.untrashMessage(dupId, signal);
            this.db.markMessageUntrashed('dest', dupId);
            restoredMessages += 1;
          }
          this.db.updateDedupeGroupStatus(group.id, 'restored', null);
          restoredGroups += 1;
          done += 1;
          this._updateJob({
            phase: 'restoring_duplicates',
            done,
            total,
            stats: { restoredGroups, restoredMessages },
          });
        },
        signal
      );

      this.db.saveNow();
      this._log(
        'success',
        'dedupe',
        `Undo complete: restored ${restoredMessages.toLocaleString()} message(s) out of Trash.`
      );
      this._finishJob('completed');
      return { restoredGroups, restoredMessages };
    } catch (err) {
      const cancelled = err?.message === 'ABORTED';
      this._log('error', 'dedupe', `Undo failed: ${err.message}`);
      this._finishJob(cancelled ? 'paused' : 'failed', cancelled ? null : err);
      throw err;
    }
  }

  /**
   * Ensures all Workspace user labels (and optional prefix / tag label) exist
   * in the destination Gmail account, returning a map of sourceLabelId -> destLabelId.
   */
  async _prepareLabelMap(sourceClient, destClient, {
    labelPrefix = '',
    migrationTagLabel = '',
    dryRun = false,
    signal = null,
  }) {
    const [srcLabels, dstLabels] = await Promise.all([
      sourceClient.listLabels(signal),
      destClient.listLabels(signal),
    ]);

    const destByLowerName = new Map(dstLabels.map((l) => [l.name.toLowerCase(), l]));
    const cleanPrefix = String(labelPrefix || '').trim().replace(/^\/+|\/+$/g, '');
    const cleanTag = String(migrationTagLabel || '').trim().replace(/^\/+|\/+$/g, '');

    const ensureDestLabel = async (fullName, color = null) => {
      const segments = fullName.split('/').filter(Boolean);
      let currentPath = '';
      let lastLabel = null;

      for (const seg of segments) {
        currentPath = currentPath ? `${currentPath}/${seg}` : seg;
        const lower = currentPath.toLowerCase();
        if (destByLowerName.has(lower)) {
          lastLabel = destByLowerName.get(lower);
        } else if (dryRun) {
          lastLabel = { id: `dryrun:${currentPath}`, name: currentPath };
          destByLowerName.set(lower, lastLabel);
        } else {
          const isLeaf = currentPath === fullName;
          const created = await destClient.createLabel(
            currentPath,
            { color: isLeaf ? color : null },
            signal
          );
          destByLowerName.set(lower, created);
          lastLabel = created;
          this._log('info', 'migrate', `Created label "${currentPath}" in destination.`);
        }
      }
      return lastLabel?.id || null;
    };

    const labelMap = new Map();
    for (const sys of MIGRATABLE_SYSTEM_LABELS) {
      labelMap.set(sys, sys);
    }

    // Sort user labels by depth so parent folders are created before children
    const userSrcLabels = srcLabels
      .filter((l) => l.type === 'user' || !SYSTEM_LABELS.has(l.id))
      .sort((a, b) => a.name.split('/').length - b.name.split('/').length);

    for (const srcLabel of userSrcLabels) {
      const targetName = cleanPrefix ? `${cleanPrefix}/${srcLabel.name}` : srcLabel.name;
      const destId = await ensureDestLabel(targetName, srcLabel.color || null);
      if (destId) {
        labelMap.set(srcLabel.id, destId);
      }
    }

    let tagLabelId = null;
    if (cleanTag) {
      tagLabelId = await ensureDestLabel(cleanTag);
    }

    return { labelMap, tagLabelId };
  }

  /**
   * Migrates emails + full attachments from Workspace (Source) to Personal Gmail (Destination).
   * - Skips identical emails already present in Destination (strict content+attachment hash or Message-ID).
   * - Optionally cleans duplicate emails already inside Destination first.
   * - Preserves labels, dates, read/starred states, threads, and attachments up to 150 MB.
   * - Fully resumable via SQLite ledger.
   */
  async runMigration(sourceClient, destClient, {
    query = '',
    includeSpamTrash = false,
    labelPrefix = '',
    migrationTagLabel = 'Migrated-Workspace',
    skipDuplicates = true,
    matchMode = 'strict',
    mergeLabelsOnSkipped = false,
    dedupeDestFirst = false,
    reindexBeforeMigrate = true,
    dryRun = false,
    concurrency = 3,
  } = {}) {
    const signal = this._startJob(
      'migrate',
      dryRun ? 'Migration Dry Run (Preview)' : 'Migrating Workspace → Personal Gmail'
    );
    this._attachCooldown(sourceClient);
    this._attachCooldown(destClient);

    const startedAt = Date.now();
    const keyLock = new KeyedLock();

    const stats = {
      totalSource: 0,
      processed: 0,
      migrated: 0,
      wouldMigrate: 0,
      skippedAlreadyMigrated: 0,
      skippedDuplicate: 0,
      skippedDraft: 0,
      failed: 0,
      bytesTransferred: 0,
      destDedupeTrashed: 0,
      dryRun,
    };

    try {
      // 1. Index Destination so we can detect identical emails already there
      if (reindexBeforeMigrate || this.db.getAccountStats('dest').total === 0) {
        await this.indexAccount('dest', destClient, {
          includeSpamTrash,
          concurrency: 5,
          signal,
          manageJob: false,
        });
      }

      // 2. Optionally deduplicate Destination first (clean up existing copies in destination)
      if (dedupeDestFirst) {
        const scanRes = await this.scanDestinationDuplicates(destClient, {
          matchMode,
          includeSpamTrash,
          reindexFirst: false,
          signal,
          manageJob: false,
        });
        if (!dryRun && scanRes.totalRemovals > 0) {
          const cleanRes = await this.executeDestinationDedupe(destClient, {
            mergeLabels: true,
            signal,
            manageJob: false,
          });
          stats.destDedupeTrashed = cleanRes.trashedCount;
        }
      }

      // 3. Index Source incrementally (NEVER wipe cached metadata even when a query is set)
      let matchedSourceIdSet = null;
      if (reindexBeforeMigrate || query || this.db.getAccountStats('source').total === 0) {
        const srcIdx = await this.indexAccount('source', sourceClient, {
          query,
          includeSpamTrash,
          forceRefresh: false,
          concurrency: 5,
          signal,
          manageJob: false,
        });
        if (query && Array.isArray(srcIdx.matchedIds)) {
          matchedSourceIdSet = new Set(srcIdx.matchedIds);
        }
      }

      // 4. Prepare / sync labels
      this._updateJob({ phase: 'syncing_labels', done: 0, total: 0, stats });
      const { labelMap, tagLabelId } = await this._prepareLabelMap(sourceClient, destClient, {
        labelPrefix,
        migrationTagLabel,
        dryRun,
        signal,
      });

      let sourceMessages = this.db.getMessagesByAccount('source', {
        includeTrash: includeSpamTrash,
        includeSpam: includeSpamTrash,
        includeDrafts: true, // Include so we explicitly count and log skipped drafts
      });
      if (matchedSourceIdSet) {
        sourceMessages = sourceMessages.filter((m) => matchedSourceIdSet.has(m.id));
      }

      stats.totalSource = sourceMessages.length;
      this._log(
        'info',
        'migrate',
        `${dryRun ? '[DRY RUN] ' : ''}Starting migration of ${sourceMessages.length.toLocaleString()} Workspace message(s) (dedupe: ${skipDuplicates ? matchMode : 'off'}).`
      );
      this._updateJob({ phase: 'migrating', done: 0, total: sourceMessages.length, stats });

      const mapLabelsForMessage = (srcLabels) => {
        const out = new Set();
        for (const id of srcLabels || []) {
          if (id === 'DRAFT' || id === 'CHAT') continue;
          if (!includeSpamTrash && (id === 'TRASH' || id === 'SPAM')) continue;
          const mapped = labelMap.get(id);
          if (mapped) out.add(mapped);
        }
        if (tagLabelId) out.add(tagLabelId);
        return Array.from(out);
      };

      const computeProgressMeta = () => {
        const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
        const rate = stats.processed / elapsedSec;
        const remaining = Math.max(0, stats.totalSource - stats.processed);
        const etaSec = rate > 0.05 ? Math.round(remaining / rate) : null;
        return {
          ...stats,
          msgsPerSec: Number(rate.toFixed(2)),
          etaSec,
        };
      };

      await mapWithConcurrency(
        sourceMessages,
        concurrency,
        async (srcMsg) => {
          // Lock per candidateKey so duplicate copies inside Source don't race each other
          await keyLock.run(srcMsg.candidateKey, async () => {
            if (signal.aborted) throw new Error('ABORTED');

            try {
              // Skip drafts
              if (srcMsg.isDraft) {
                stats.skippedDraft += 1;
                if (!dryRun) {
                  this.db.recordMigration({
                    sourceId: srcMsg.id,
                    candidateKey: srcMsg.candidateKey,
                    status: 'skipped_draft',
                    reason: 'Draft messages are skipped',
                    subject: srcMsg.subject,
                    fromAddr: srcMsg.fromAddr,
                    sizeBytes: srcMsg.sizeEstimate,
                  });
                }
                return;
              }

              // Skip messages already migrated in an earlier run (resumability)
              const prior = this.db.getMigrationRecord(srcMsg.id);
              if (prior && prior.status === 'migrated') {
                stats.skippedAlreadyMigrated += 1;
                return;
              }

              let fetchedRaw = null;
              let srcContentHash = srcMsg.contentHash || null;
              let srcAttachmentCount = srcMsg.attachmentCount || 0;

              // Check for identical email already in Destination
              if (skipDuplicates) {
                const destCandidates = this.db.findDestByCandidateKey(srcMsg.candidateKey, {
                  includeTrash: includeSpamTrash,
                  includeSpam: includeSpamTrash,
                });

                if (destCandidates.length > 0) {
                  let matchedDest = null;

                  if (matchMode === 'message_id') {
                    matchedDest = destCandidates[0];
                  } else {
                    // Strict mode: verify canonical content + attachment hash match
                    if (!srcContentHash) {
                      fetchedRaw = await sourceClient.getMessageRaw(srcMsg.id, signal);
                      const fp = await computeCanonicalFingerprint(fetchedRaw.rawBuffer);
                      srcContentHash = fp.contentHash;
                      srcAttachmentCount = fp.attachmentCount;
                      this.db.updateMessageContentHash('source', srcMsg.id, srcContentHash, srcAttachmentCount);
                    }

                    for (const cand of destCandidates) {
                      const destFp = await this._ensureContentHash('dest', destClient, cand, signal);
                      if (destFp.contentHash === srcContentHash) {
                        matchedDest = cand;
                        break;
                      }
                    }
                  }

                  if (matchedDest) {
                    stats.skippedDuplicate += 1;
                    if (!dryRun) {
                      // Optionally merge Workspace user labels onto the existing destination email
                      if (mergeLabelsOnSkipped) {
                        const desiredLabels = mapLabelsForMessage(srcMsg.labelIds).filter(
                          (l) => !SYSTEM_LABELS.has(l) || l === 'STARRED'
                        );
                        const existingDestSet = new Set(matchedDest.labelIds || []);
                        const toAdd = desiredLabels.filter((l) => !existingDestSet.has(l));
                        if (toAdd.length > 0) {
                          await destClient.modifyMessageLabels(
                            matchedDest.id,
                            { addLabelIds: toAdd },
                            signal
                          );
                          this.db.updateMessageLabels(
                            'dest',
                            matchedDest.id,
                            Array.from(new Set([...existingDestSet, ...toAdd]))
                          );
                        }
                      }

                      this.db.recordMigration({
                        sourceId: srcMsg.id,
                        destId: matchedDest.id,
                        candidateKey: srcMsg.candidateKey,
                        contentHash: srcContentHash,
                        status: 'skipped_duplicate',
                        reason:
                          matchMode === 'strict'
                            ? 'Identical email (content & attachments verified) already in destination'
                            : 'Matching Message-ID already in destination',
                        subject: srcMsg.subject,
                        fromAddr: srcMsg.fromAddr,
                        sizeBytes: srcMsg.sizeEstimate,
                      });
                    }
                    return;
                  }
                }
              }

              if (dryRun) {
                stats.wouldMigrate += 1;
                return;
              }

              // Download full raw RFC 5322 email (includes all attachments & inline images)
              if (!fetchedRaw) {
                fetchedRaw = await sourceClient.getMessageRaw(srcMsg.id, signal);
              }
              if (!srcContentHash) {
                const fp = await computeCanonicalFingerprint(fetchedRaw.rawBuffer);
                srcContentHash = fp.contentHash;
                srcAttachmentCount = fp.attachmentCount;
                this.db.updateMessageContentHash('source', srcMsg.id, srcContentHash, srcAttachmentCount);
              }

              const destLabelIds = mapLabelsForMessage(srcMsg.labelIds);
              const inserted = await destClient.insertMessageRaw(
                fetchedRaw.rawBuffer,
                destLabelIds,
                signal
              );

              // Immediately register in destination index so later duplicate copies in Source are skipped!
              this.db.upsertMessage({
                account: 'dest',
                msgId: inserted.id,
                threadId: inserted.threadId || null,
                candidateKey: srcMsg.candidateKey,
                messageIdHeader: srcMsg.messageIdHeader,
                contentHash: srcContentHash,
                subject: srcMsg.subject,
                fromAddr: srcMsg.fromAddr,
                toAddr: srcMsg.toAddr,
                dateHeader: srcMsg.dateHeader,
                internalDate: srcMsg.internalDate,
                sizeEstimate: fetchedRaw.rawBuffer.length,
                attachmentCount: srcAttachmentCount,
                labelIds: destLabelIds,
              });

              this.db.recordMigration({
                sourceId: srcMsg.id,
                destId: inserted.id,
                candidateKey: srcMsg.candidateKey,
                contentHash: srcContentHash,
                status: 'migrated',
                reason: null,
                subject: srcMsg.subject,
                fromAddr: srcMsg.fromAddr,
                sizeBytes: fetchedRaw.rawBuffer.length,
              });

              stats.migrated += 1;
              stats.bytesTransferred += fetchedRaw.rawBuffer.length;
            } catch (err) {
              if (err?.message === 'ABORTED') throw err;
              stats.failed += 1;
              if (!dryRun) {
                this.db.recordMigration({
                  sourceId: srcMsg.id,
                  candidateKey: srcMsg.candidateKey,
                  status: 'failed',
                  reason: err.message,
                  subject: srcMsg.subject,
                  fromAddr: srcMsg.fromAddr,
                  sizeBytes: srcMsg.sizeEstimate,
                });
              }
              this._log('error', 'migrate', `Failed "${srcMsg.subject}": ${err.message}`);
            } finally {
              stats.processed += 1;
              if (stats.processed % 3 === 0 || stats.processed === stats.totalSource) {
                this._updateJob({
                  phase: 'migrating',
                  done: stats.processed,
                  total: stats.totalSource,
                  cooldownMessage: null,
                  stats: computeProgressMeta(),
                });
              }
            }
          });
        },
        signal
      );

      this.db.saveNow();
      const summaryText = dryRun
        ? `Dry run finished: ${stats.wouldMigrate.toLocaleString()} email(s) to migrate, ${stats.skippedDuplicate.toLocaleString()} identical duplicate(s) to skip, ${stats.skippedAlreadyMigrated.toLocaleString()} already migrated, ${stats.skippedDraft.toLocaleString()} draft(s) skipped.`
        : `Migration finished: ${stats.migrated.toLocaleString()} migrated, ${stats.skippedDuplicate.toLocaleString()} identical duplicate(s) skipped, ${stats.skippedAlreadyMigrated.toLocaleString()} previously migrated, ${stats.failed.toLocaleString()} failed.`;

      this._log(stats.failed > 0 ? 'warn' : 'success', 'migrate', summaryText, stats);
      this._finishJob('completed', null, summaryText);
      return stats;
    } catch (err) {
      const cancelled = err?.message === 'ABORTED';
      this._log(
        cancelled ? 'warn' : 'error',
        'migrate',
        cancelled
          ? `Migration paused cleanly at ${stats.processed.toLocaleString()} / ${stats.totalSource.toLocaleString()}. Click Start/Resume anytime to continue.`
          : `Migration stopped with error: ${err.message}`
      );
      this._finishJob(cancelled ? 'paused' : 'failed', cancelled ? null : err);
      throw err;
    }
  }
}
