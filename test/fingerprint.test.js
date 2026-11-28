import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCandidateKey,
  computeCanonicalFingerprint,
  computeLabelsToMerge,
  normalizeMessageId,
  pickKeeper,
} from '../src/fingerprint.js';

function makeRawEmail({
  received = 'from mx1.example.com by mail.google.com; Mon, 01 Jan 2026 10:00:00 +0000',
  messageId = '<msg-100@example.com>',
  from = 'Alice <alice@example.com>',
  to = 'Bob <bob@gmail.com>',
  subject = 'Quarterly Invoice',
  date = 'Mon, 01 Jan 2026 10:00:00 +0000',
  body = 'Hello Bob,\r\nPlease find the invoice attached.\r\n',
  attachmentName = null,
  attachmentContent = null,
} = {}) {
  if (!attachmentName) {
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

  const boundary = '----=_Part_Test_12345';
  const b64 = Buffer.from(attachmentContent).toString('base64');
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
      `Content-Type: application/pdf; name="${attachmentName}"`,
      `Content-Disposition: attachment; filename="${attachmentName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      b64,
      `--${boundary}--`,
      '',
    ].join('\r\n')
  );
}

test('normalizeMessageId normalizes casing, whitespace, and angle brackets', () => {
  assert.equal(normalizeMessageId('  <ABC@Example.COM> '), '<abc@example.com>');
  assert.equal(normalizeMessageId('abc@example.com'), '<abc@example.com>');
  assert.equal(normalizeMessageId('   '), null);
});

test('buildCandidateKey uses Message-ID when present and deterministic fallback when missing', () => {
  assert.equal(
    buildCandidateKey({ messageId: '<Foo@Bar.com>' }),
    'mid:<foo@bar.com>'
  );
  const k1 = buildCandidateKey({
    from: 'A@x.com',
    to: 'B@y.com',
    date: 'Mon, 1 Jan 2026',
    subject: 'Hi',
    sizeEstimate: 500,
  });
  const k2 = buildCandidateKey({
    from: 'a@x.com ',
    to: ' b@y.com',
    date: 'Mon, 1 Jan 2026',
    subject: 'Hi',
    sizeEstimate: 500,
  });
  assert.ok(k1.startsWith('fallback:'));
  assert.equal(k1, k2);
});

test('canonical fingerprint ignores Received headers and matches identical attachments', async () => {
  const emailA = makeRawEmail({
    received: 'from hop1.workspace.google.com; Mon, 01 Jan 2026 10:00:01 +0000',
    attachmentName: 'invoice.pdf',
    attachmentContent: 'PDF-BYTES-123456',
  });
  const emailB = makeRawEmail({
    received: 'from forwarder.gmail.com; Tue, 02 Jan 2026 15:22:00 +0000',
    attachmentName: 'invoice.pdf',
    attachmentContent: 'PDF-BYTES-123456',
  });

  const fpA = await computeCanonicalFingerprint(emailA);
  const fpB = await computeCanonicalFingerprint(emailB);

  assert.equal(fpA.contentHash, fpB.contentHash);
  assert.equal(fpA.attachmentCount, 1);
  assert.equal(fpA.attachments[0].filename, 'invoice.pdf');
});

test('canonical fingerprint distinguishes different attachment bytes even with same Message-ID', async () => {
  const emailA = makeRawEmail({
    messageId: '<reused-id@example.com>',
    attachmentName: 'invoice.pdf',
    attachmentContent: 'PDF-VERSION-1',
  });
  const emailB = makeRawEmail({
    messageId: '<reused-id@example.com>',
    attachmentName: 'invoice.pdf',
    attachmentContent: 'PDF-VERSION-2',
  });

  const fpA = await computeCanonicalFingerprint(emailA);
  const fpB = await computeCanonicalFingerprint(emailB);

  assert.notEqual(fpA.contentHash, fpB.contentHash);
});

test('pickKeeper prefers live inbox/sent copy with most user labels and earliest arrival', () => {
  const msgs = [
    { id: 'm_trash', internalDate: 1000, labelIds: ['TRASH', 'Label_1', 'Label_2'] },
    { id: 'm_plain', internalDate: 1500, labelIds: ['INBOX'] },
    { id: 'm_rich_late', internalDate: 3000, labelIds: ['INBOX', 'Label_Work', 'STARRED'] },
    { id: 'm_rich_early', internalDate: 2000, labelIds: ['INBOX', 'Label_Work', 'STARRED'] },
  ];

  const keeper = pickKeeper(msgs);
  assert.equal(keeper.id, 'm_rich_early');
});

test('computeLabelsToMerge collects user labels and STARRED/IMPORTANT without TRASH/SPAM/UNREAD', () => {
  const keeper = { id: 'k1', labelIds: ['INBOX', 'Label_A'] };
  const dups = [
    { id: 'd1', labelIds: ['Label_A', 'Label_B', 'STARRED', 'UNREAD', 'TRASH'] },
    { id: 'd2', labelIds: ['Label_C', 'IMPORTANT', 'SPAM'] },
  ];

  assert.deepEqual(computeLabelsToMerge(keeper, dups), ['IMPORTANT', 'Label_B', 'Label_C', 'STARRED']);
});
