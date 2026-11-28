import assert from 'node:assert/strict';
import test from 'node:test';
import { StateDB } from '../src/db.js';
import { MigrationEngine } from '../src/engine.js';
import { buildCandidateKey, normalizeMessageId } from '../src/fingerprint.js';

function makeRawEmail({
  received = 'from mx.example.com; Mon, 01 Jan 2026 10:00:00 +0000',
  messageId,
  from = 'Alice <alice@company.com>',
  to = 'Bob <bob@gmail.com>',
  subject = 'Test Email',
  date = 'Mon, 01 Jan 2026 10:00:00 +0000',
  body = 'Hello world',
  attachment = null,
}) {
  if (!attachment) {
    return Buffer.from(
      [
        `Received: ${received}`,
        `Message-ID: ${messageId}`,
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Date: ${date}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
        '',
        body,
      ].join('\r\n')
    );
  }
  const boundary = '----=_MockBoundary_99';
  return Buffer.from(
    [
      `Received: ${received}`,
      `Message-ID: ${messageId}`,
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${date}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      body,
      `--${boundary}`,
      `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(attachment.content).toString('base64'),
      `--${boundary}--`,
      '',
    ].join('\r\n')
  );
}

/**
 * In-memory mock implementing the GmailClient interface so we can run full
 * end-to-end migration and deduplication tests deterministically.
 */
class MockGmailClient {
  constructor(name) {
    this.name = name;
    this.messages = new Map();
    this.labels = new Map([
      ['INBOX', { id: 'INBOX', name: 'INBOX', type: 'system' }],
      ['SENT', { id: 'SENT', name: 'SENT', type: 'system' }],
      ['TRASH', { id: 'TRASH', name: 'TRASH', type: 'system' }],
      ['SPAM', { id: 'SPAM', name: 'SPAM', type: 'system' }],
      ['STARRED', { id: 'STARRED', name: 'STARRED', type: 'system' }],
      ['UNREAD', { id: 'UNREAD', name: 'UNREAD', type: 'system' }],
    ]);
    this._seq = 1;
  }

  seedLabel(id, name) {
    this.labels.set(id, { id, name, type: 'user' });
  }

  seedMessage({ id, messageId, from, to, subject, date, internalDate, labelIds = ['INBOX'], body, received, attachment }) {
    const rawBuffer = makeRawEmail({ received, messageId, from, to, subject, date, body, attachment });
    this.messages.set(id, {
      msgId: id,
      threadId: `th_${id}`,
      messageIdHeader: normalizeMessageId(messageId),
      fromAddr: from || 'Alice <alice@company.com>',
      toAddr: to || 'Bob <bob@gmail.com>',
      subject: subject || 'Test Email',
      dateHeader: date || 'Mon, 01 Jan 2026 10:00:00 +0000',
      internalDate: internalDate || Date.now(),
      sizeEstimate: rawBuffer.length,
      labelIds: [...labelIds],
      rawBuffer,
    });
  }

  async listLabels() {
    return Array.from(this.labels.values());
  }

  async createLabel(name) {
    const id = `Label_${this._seq++}`;
    const label = { id, name, type: 'user' };
    this.labels.set(id, label);
    return label;
  }

  async listMessageIds({ includeSpamTrash = false } = {}) {
    const ids = [];
    for (const [id, m] of this.messages.entries()) {
      const isTrashOrSpam = m.labelIds.includes('TRASH') || m.labelIds.includes('SPAM');
      if (!includeSpamTrash && isTrashOrSpam) continue;
      ids.push(id);
    }
    return ids;
  }

  async getMessageMetadata(msgId) {
    const m = this.messages.get(msgId);
    if (!m) throw new Error(`Missing message ${msgId}`);
    const candidateKey = buildCandidateKey({
      messageId: m.messageIdHeader,
      from: m.fromAddr,
      to: m.toAddr,
      date: m.dateHeader,
      subject: m.subject,
      sizeEstimate: m.sizeEstimate,
    });
    return {
      msgId: m.msgId,
      threadId: m.threadId,
      candidateKey,
      messageIdHeader: m.messageIdHeader,
      subject: m.subject,
      fromAddr: m.fromAddr,
      toAddr: m.toAddr,
      dateHeader: m.dateHeader,
      internalDate: m.internalDate,
      sizeEstimate: m.sizeEstimate,
      labelIds: [...m.labelIds],
    };
  }

  async getMessageRaw(msgId) {
    const m = this.messages.get(msgId);
    if (!m) throw new Error(`Missing message ${msgId}`);
    return {
      msgId: m.msgId,
      threadId: m.threadId,
      labelIds: [...m.labelIds],
      internalDate: m.internalDate,
      sizeEstimate: m.sizeEstimate,
      rawBuffer: Buffer.from(m.rawBuffer),
    };
  }

  async insertMessageRaw(rawBuffer, labelIds = []) {
    const id = `inserted_${this._seq++}`;
    const text = rawBuffer.toString('utf8');
    const midMatch = text.match(/^Message-ID:\s*(.+)$/im);
    const subjMatch = text.match(/^Subject:\s*(.+)$/im);
    this.messages.set(id, {
      msgId: id,
      threadId: `th_${id}`,
      messageIdHeader: normalizeMessageId(midMatch?.[1]),
      fromAddr: 'migrated',
      toAddr: 'migrated',
      subject: subjMatch?.[1]?.trim() || '',
      dateHeader: '',
      internalDate: Date.now(),
      sizeEstimate: rawBuffer.length,
      labelIds: [...labelIds],
      rawBuffer: Buffer.from(rawBuffer),
    });
    return { id, threadId: `th_${id}` };
  }

  async modifyMessageLabels(msgId, { addLabelIds = [], removeLabelIds = [] }) {
    const m = this.messages.get(msgId);
    if (!m) throw new Error(`Missing message ${msgId}`);
    const set = new Set(m.labelIds);
    for (const l of addLabelIds) set.add(l);
    for (const l of removeLabelIds) set.delete(l);
    m.labelIds = Array.from(set);
    return m;
  }

  async trashMessage(msgId) {
    const m = this.messages.get(msgId);
    if (!m) throw new Error(`Missing message ${msgId}`);
    m.labelIds = Array.from(new Set([...m.labelIds.filter((l) => l !== 'INBOX'), 'TRASH']));
    return m;
  }

  async untrashMessage(msgId) {
    const m = this.messages.get(msgId);
    if (!m) throw new Error(`Missing message ${msgId}`);
    m.labelIds = m.labelIds.filter((l) => l !== 'TRASH');
    return m;
  }

  liveMessages() {
    return Array.from(this.messages.values()).filter((m) => !m.labelIds.includes('TRASH'));
  }
}

test('End-to-end migration skips identical emails, preserves attachments/labels, handles source duplicates, and protects against Message-ID collisions', async () => {
  const db = await new StateDB(':memory:').init();
  const engine = new MigrationEngine({ db });

  const source = new MockGmailClient('workspace');
  const dest = new MockGmailClient('personal');

  source.seedLabel('L_CLIENTS', 'Clients/Acme');
  const pdfPayload = Buffer.from('%PDF-1.7 BINARY ATTACHMENT DATA 0123456789');

  // 1. Unique email with attachment (should migrate with label Workspace/Clients/Acme + Migrated-Workspace)
  source.seedMessage({
    id: 'src_unique',
    messageId: '<unique-1@corp.com>',
    subject: 'Contract PDF',
    body: 'Signed contract attached.',
    labelIds: ['INBOX', 'L_CLIENTS', 'STARRED'],
    attachment: { filename: 'contract.pdf', contentType: 'application/pdf', content: pdfPayload },
  });

  // 2. Identical email already in Destination (different Received header, same body & attachment -> MUST SKIP)
  source.seedMessage({
    id: 'src_dup_in_dest',
    received: 'from workspace-mx; Mon, 01 Jan 2026 10:00:00 +0000',
    messageId: '<already-there@corp.com>',
    subject: 'Flight Confirmation',
    body: 'Booking ref ABC123',
    labelIds: ['INBOX'],
    attachment: { filename: 'ticket.pdf', contentType: 'application/pdf', content: 'TICKET-BYTES' },
  });
  dest.seedMessage({
    id: 'dst_existing',
    received: 'from personal-mx; Mon, 01 Jan 2026 10:00:05 +0000',
    messageId: '<already-there@corp.com>',
    subject: 'Flight Confirmation',
    body: 'Booking ref ABC123',
    labelIds: ['INBOX'],
    attachment: { filename: 'ticket.pdf', contentType: 'application/pdf', content: 'TICKET-BYTES' },
  });

  // 3. Message-ID collision with DIFFERENT content in Destination (strict mode MUST MIGRATE, not falsely skip!)
  source.seedMessage({
    id: 'src_collision',
    messageId: '<bad-crm-reused-id@crm.com>',
    subject: 'Invoice #2',
    body: 'Amount due: £2,000',
    labelIds: ['INBOX'],
  });
  dest.seedMessage({
    id: 'dst_collision',
    messageId: '<bad-crm-reused-id@crm.com>',
    subject: 'Invoice #1',
    body: 'Amount due: £1,000',
    labelIds: ['INBOX'],
  });

  // 4. Two identical copies inside Source itself (KeyedLock MUST migrate only 1 and skip the 2nd!)
  source.seedMessage({
    id: 'src_self_dup_1',
    messageId: '<self-dup@corp.com>',
    subject: 'Newsletter',
    body: 'Same newsletter content',
    labelIds: ['INBOX'],
  });
  source.seedMessage({
    id: 'src_self_dup_2',
    messageId: '<self-dup@corp.com>',
    subject: 'Newsletter',
    body: 'Same newsletter content',
    labelIds: ['INBOX'],
  });

  // 5. Draft in source (MUST skip as draft)
  source.seedMessage({
    id: 'src_draft',
    messageId: '<draft-1@corp.com>',
    subject: 'Unfinished thought',
    body: 'WIP',
    labelIds: ['DRAFT'],
  });

  const stats = await engine.runMigration(source, dest, {
    labelPrefix: 'Workspace',
    migrationTagLabel: 'Migrated-Workspace',
    skipDuplicates: true,
    matchMode: 'strict',
    concurrency: 3,
  });

  assert.equal(stats.migrated, 3, 'Should migrate unique + collision + 1 copy of self-dup');
  assert.equal(stats.skippedDuplicate, 2, 'Should skip 1 dest duplicate + 1 second copy of source self-dup');
  assert.equal(stats.skippedDraft, 1, 'Should skip draft');
  assert.equal(stats.failed, 0);

  // Verify nested label + tag label were created in Destination
  const destLabelNames = Array.from(dest.labels.values()).map((l) => l.name);
  assert.ok(destLabelNames.includes('Workspace'));
  assert.ok(destLabelNames.includes('Workspace/Clients'));
  assert.ok(destLabelNames.includes('Workspace/Clients/Acme'));
  assert.ok(destLabelNames.includes('Migrated-Workspace'));

  // Verify attachment raw bytes arrived intact
  const migratedContract = dest.liveMessages().find((m) => m.subject === 'Contract PDF');
  assert.ok(migratedContract, 'Contract PDF email should be in destination');
  assert.ok(
    migratedContract.rawBuffer.toString('utf8').includes(pdfPayload.toString('base64')),
    'Attachment bytes must be preserved verbatim'
  );

  // Verify resuming / running a second time is 100% idempotent (0 new inserts)
  const rerunStats = await engine.runMigration(source, dest, {
    labelPrefix: 'Workspace',
    migrationTagLabel: 'Migrated-Workspace',
    skipDuplicates: true,
    matchMode: 'strict',
    concurrency: 3,
  });
  assert.equal(rerunStats.migrated, 0);
  assert.equal(rerunStats.skippedAlreadyMigrated, 3);
  assert.equal(rerunStats.skippedDuplicate, 2);

  db.close();
});

test('Destination deduplicator keeps 1 best copy out of N duplicates, merges labels, ignores non-identical collisions, and supports Undo', async () => {
  const db = await new StateDB(':memory:').init();
  const engine = new MigrationEngine({ db });
  const dest = new MockGmailClient('personal');

  dest.seedLabel('L_TAX', 'Taxes');
  dest.seedLabel('L_RECEIPTS', 'Receipts');

  // Group A: 3 identical copies with different labels/timestamps -> should keep 1, merge Taxes + Receipts + STARRED, trash 2
  dest.seedMessage({
    id: 'dupA_1',
    messageId: '<tax-2025@hmrc.gov.uk>',
    subject: 'HMRC Receipt',
    body: 'Payment confirmed.',
    internalDate: 1000,
    labelIds: ['INBOX', 'L_TAX'],
    attachment: { filename: 'receipt.pdf', contentType: 'application/pdf', content: 'HMRC-PDF-DATA' },
  });
  dest.seedMessage({
    id: 'dupA_2',
    messageId: '<tax-2025@hmrc.gov.uk>',
    subject: 'HMRC Receipt',
    body: 'Payment confirmed.',
    internalDate: 2000,
    labelIds: ['L_RECEIPTS', 'STARRED'],
    attachment: { filename: 'receipt.pdf', contentType: 'application/pdf', content: 'HMRC-PDF-DATA' },
  });
  dest.seedMessage({
    id: 'dupA_3',
    messageId: '<tax-2025@hmrc.gov.uk>',
    subject: 'HMRC Receipt',
    body: 'Payment confirmed.',
    internalDate: 3000,
    labelIds: ['INBOX'],
    attachment: { filename: 'receipt.pdf', contentType: 'application/pdf', content: 'HMRC-PDF-DATA' },
  });

  // Group B: 2 identical copies -> keep 1, trash 1
  dest.seedMessage({
    id: 'dupB_1',
    messageId: '<welcome@bank.co.uk>',
    subject: 'Welcome',
    body: 'Account opened.',
    internalDate: 1500,
    labelIds: ['INBOX'],
  });
  dest.seedMessage({
    id: 'dupB_2',
    messageId: '<welcome@bank.co.uk>',
    subject: 'Welcome',
    body: 'Account opened.',
    internalDate: 2500,
    labelIds: ['INBOX'],
  });

  // Non-identical collision: same Message-ID, different body -> strict mode MUST NOT touch either copy!
  dest.seedMessage({
    id: 'col_1',
    messageId: '<broken-mailer@shop.com>',
    subject: 'Order 1',
    body: 'Shoes',
    internalDate: 1000,
    labelIds: ['INBOX'],
  });
  dest.seedMessage({
    id: 'col_2',
    messageId: '<broken-mailer@shop.com>',
    subject: 'Order 2',
    body: 'Jacket',
    internalDate: 2000,
    labelIds: ['INBOX'],
  });

  // 1. Scan & Preview
  const scan = await engine.scanDestinationDuplicates(dest, { matchMode: 'strict' });
  assert.equal(scan.verifiedGroups, 2);
  assert.equal(scan.totalRemovals, 3, '2 extras from Group A + 1 extra from Group B');
  assert.equal(scan.falsePositivesAvoided, 2, 'Both non-identical collision messages ignored');

  // 2. Execute Cleanup (merge labels + move extras to Trash)
  const exec = await engine.executeDestinationDedupe(dest, { mergeLabels: true });
  assert.equal(exec.cleanedGroups, 2);
  assert.equal(exec.trashedCount, 3);

  // Verify Group A keeper has merged labels (L_TAX + L_RECEIPTS + STARRED) and only 1 live copy remains
  const liveHMRC = dest.liveMessages().filter((m) => m.subject === 'HMRC Receipt');
  assert.equal(liveHMRC.length, 1, 'Exactly 1 HMRC copy must remain live');
  assert.ok(liveHMRC[0].labelIds.includes('L_TAX'));
  assert.ok(liveHMRC[0].labelIds.includes('L_RECEIPTS'));
  assert.ok(liveHMRC[0].labelIds.includes('STARRED'));

  // Verify Group B has exactly 1 live copy
  const liveBank = dest.liveMessages().filter((m) => m.subject === 'Welcome');
  assert.equal(liveBank.length, 1);

  // Verify non-identical collision emails are BOTH still live
  assert.equal(dest.liveMessages().filter((m) => m.messageIdHeader === '<broken-mailer@shop.com>').length, 2);

  // 3. Undo Cleanup -> restores all 3 trashed duplicates cleanly
  const undo = await engine.undoDestinationDedupe(dest, { runId: scan.runId });
  assert.equal(undo.restoredGroups, 2);
  assert.equal(undo.restoredMessages, 3);
  assert.equal(dest.liveMessages().filter((m) => m.subject === 'HMRC Receipt').length, 3);
  assert.equal(dest.liveMessages().filter((m) => m.subject === 'Welcome').length, 2);

  db.close();
});
