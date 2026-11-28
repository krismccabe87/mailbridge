import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';

export const SYSTEM_LABELS = new Set([
  'INBOX',
  'SENT',
  'DRAFT',
  'SPAM',
  'TRASH',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'CHAT',
  'SNOOZED',
  'SCHEDULED',
  'OPENED',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]);

/**
 * System labels safe to preserve when inserting a message into the destination Gmail account.
 */
export const MIGRATABLE_SYSTEM_LABELS = new Set([
  'INBOX',
  'SENT',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'TRASH',
  'SPAM',
]);

export function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeHeaderValue(val) {
  if (!val) return '';
  return String(val).replace(/\s+/g, ' ').trim();
}

export function normalizeMessageId(messageId) {
  if (!messageId) return null;
  const cleaned = String(messageId).replace(/\s+/g, '').trim().toLowerCase();
  if (!cleaned) return null;
  // Strip wrapping angle brackets and re-wrap consistently
  const inner = cleaned.replace(/^<+/, '').replace(/>+$/, '');
  if (!inner) return null;
  return `<${inner}>`;
}

export function extractHeadersMap(headers = []) {
  const map = {};
  for (const h of headers) {
    if (!h?.name) continue;
    const key = h.name.toLowerCase();
    if (!(key in map)) {
      map[key] = h.value || '';
    }
  }
  return map;
}

/**
 * Computes a fast metadata-level candidate key for grouping potential duplicates.
 * Uses normalized RFC 5322 Message-ID when available; otherwise hashes
 * (from, to, date, subject, sizeEstimate).
 */
export function buildCandidateKey({ messageId, from, to, date, subject, sizeEstimate }) {
  const normMid = normalizeMessageId(messageId);
  if (normMid) {
    return `mid:${normMid}`;
  }
  const basis = [
    normalizeHeaderValue(from).toLowerCase(),
    normalizeHeaderValue(to).toLowerCase(),
    normalizeHeaderValue(date).toLowerCase(),
    normalizeHeaderValue(subject).toLowerCase(),
    String(sizeEstimate || 0),
  ].join('\n');
  return `fallback:${sha256(basis)}`;
}

function normalizeAddressObject(addrObj) {
  if (!addrObj) return '';
  if (Array.isArray(addrObj)) {
    return addrObj.map(normalizeAddressObject).filter(Boolean).sort().join(',');
  }
  if (addrObj.value && Array.isArray(addrObj.value)) {
    return addrObj.value
      .map((v) => `${(v.address || '').toLowerCase().trim()}|${(v.name || '').trim().toLowerCase()}`)
      .sort()
      .join(',');
  }
  if (addrObj.text) {
    return normalizeHeaderValue(addrObj.text).toLowerCase();
  }
  return '';
}

function normalizeBodyText(text) {
  if (!text) return '';
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/**
 * Parses a raw RFC 5322 email buffer and computes a canonical SHA-256 fingerprint
 * covering headers (From, To, Cc, Subject, Date), text/HTML bodies, and every
 * attachment's filename, content-type, size, and SHA-256 digest.
 *
 * Transport-only headers (Received, Delivered-To, ARC-*, Return-Path, etc.) are
 * intentionally excluded so identical copies delivered via different hops still match.
 */
export async function computeCanonicalFingerprint(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  const parsed = await simpleParser(buf);

  const dateStr = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())
    ? String(Math.floor(parsed.date.getTime() / 1000))
    : normalizeHeaderValue(parsed.headers?.get?.('date')).toLowerCase();

  const attachments = (parsed.attachments || []).map((att) => {
    const contentBuf = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(att.content || '');
    return {
      filename: (att.filename || '').trim().toLowerCase(),
      contentType: (att.contentType || '').trim().toLowerCase(),
      size: contentBuf.length,
      sha256: sha256(contentBuf),
    };
  });

  // Sort deterministically so MIME part reordering doesn't break equality
  attachments.sort((a, b) =>
    `${a.sha256}|${a.filename}|${a.contentType}`.localeCompare(
      `${b.sha256}|${b.filename}|${b.contentType}`
    )
  );

  const canonicalObject = {
    from: normalizeAddressObject(parsed.from),
    to: normalizeAddressObject(parsed.to),
    cc: normalizeAddressObject(parsed.cc),
    subject: normalizeHeaderValue(parsed.subject),
    date: dateStr,
    text: normalizeBodyText(parsed.text),
    html: normalizeBodyText(parsed.html),
    attachments,
  };

  const contentHash = sha256(JSON.stringify(canonicalObject));

  return {
    contentHash,
    messageId: normalizeMessageId(parsed.messageId),
    subject: normalizeHeaderValue(parsed.subject),
    from: parsed.from?.text || '',
    date: parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())
      ? parsed.date.toISOString()
      : '',
    attachmentCount: attachments.length,
    attachments: attachments.map(({ filename, contentType, size }) => ({
      filename,
      contentType,
      size,
    })),
  };
}

/**
 * Returns true if a label ID is a user-created label (not a Gmail system label).
 */
export function isUserLabel(labelId) {
  return Boolean(labelId) && !SYSTEM_LABELS.has(labelId);
}

/**
 * Selects the single best message to KEEP from a list of verified identical duplicates.
 * Priority:
 *  1. Not in TRASH or SPAM (prefer live mailbox copies)
 *  2. Has SENT or INBOX label
 *  3. Higher count of user labels (+1 if STARRED)
 *  4. Earliest internalDate (original arrival)
 *  5. Deterministic tie-breaker on message id
 */
export function pickKeeper(messages) {
  if (!messages || messages.length === 0) return null;
  const sorted = [...messages].sort((a, b) => {
    const labelsA = new Set(a.labelIds || []);
    const labelsB = new Set(b.labelIds || []);

    const health = (s) => (s.has('TRASH') ? 0 : s.has('SPAM') ? 1 : 2);
    const hDiff = health(labelsB) - health(labelsA);
    if (hDiff !== 0) return hDiff;

    const primary = (s) => (s.has('SENT') || s.has('INBOX') ? 1 : 0);
    const pDiff = primary(labelsB) - primary(labelsA);
    if (pDiff !== 0) return pDiff;

    const richness = (s) => {
      let score = 0;
      for (const l of s) {
        if (isUserLabel(l)) score += 2;
      }
      if (s.has('STARRED')) score += 1;
      return score;
    };
    const rDiff = richness(labelsB) - richness(labelsA);
    if (rDiff !== 0) return rDiff;

    const dateA = Number(a.internalDate || 0);
    const dateB = Number(b.internalDate || 0);
    if (dateA !== dateB) return dateA - dateB;

    return String(a.id).localeCompare(String(b.id));
  });

  return sorted[0];
}

/**
 * Computes labels present on duplicate copies that should be merged onto the keeper
 * before trashing the duplicates (user labels + STARRED + IMPORTANT).
 */
export function computeLabelsToMerge(keeper, duplicates) {
  const keeperLabels = new Set(keeper.labelIds || []);
  const toAdd = new Set();

  for (const dup of duplicates) {
    for (const labelId of dup.labelIds || []) {
      if (keeperLabels.has(labelId)) continue;
      if (isUserLabel(labelId) || labelId === 'STARRED' || labelId === 'IMPORTANT') {
        toAdd.add(labelId);
      }
    }
  }

  return Array.from(toAdd).sort();
}
