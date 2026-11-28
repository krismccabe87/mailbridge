import { Readable } from 'node:stream';
import { buildCandidateKey, extractHeadersMap, normalizeHeaderValue, normalizeMessageId } from './fingerprint.js';

/**
 * Official Gmail API per-user quota costs (limit is 15,000 units/minute/user = 250 units/sec).
 */
export const QUOTA_COST = {
  getProfile: 1,
  labelsList: 1,
  labelsCreate: 5,
  messagesList: 5,
  messagesGet: 5,
  messagesInsert: 25,
  messagesModify: 5,
  messagesTrash: 5,
  messagesUntrash: 5,
};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isAuthError(err) {
  const status = Number(err?.code || err?.response?.status || err?.status || 0);
  if (status === 401) return true;
  const msg = String(err?.message || err?.response?.data?.error?.message || '').toLowerCase();
  if (msg.includes('invalid credentials') || msg.includes('unauthenticated')) return true;
  return false;
}

export function isQuotaError(err) {
  const status = Number(err?.code || err?.response?.status || err?.status || 0);
  const reason = String(
    err?.errors?.[0]?.reason ||
    err?.response?.data?.error?.errors?.[0]?.reason ||
    err?.response?.data?.error?.status ||
    ''
  ).toLowerCase();
  const msg = String(err?.message || err?.response?.data?.error?.message || '').toLowerCase();

  if (status === 429) return true;
  if (
    status === 403 &&
    (reason.includes('ratelimit') ||
      reason.includes('quota') ||
      msg.includes('quota exceeded') ||
      msg.includes('rate limit') ||
      msg.includes('units per minute'))
  ) {
    return true;
  }
  if (
    msg.includes('quota exceeded') ||
    msg.includes('units per minute') ||
    msg.includes('rate limit') ||
    msg.includes('too many concurrent')
  ) {
    return true;
  }
  return false;
}

export function isRetryableError(err) {
  if (isQuotaError(err)) return true;

  const status = Number(err?.code || err?.response?.status || err?.status || 0);
  if ([500, 502, 503, 504].includes(status)) return true;

  const reason = String(
    err?.errors?.[0]?.reason ||
    err?.response?.data?.error?.errors?.[0]?.reason ||
    ''
  ).toLowerCase();
  if (status === 403 && reason === 'backenderror') return true;

  const code = String(err?.code || '');
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE'].includes(code)) {
    return true;
  }

  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('socket hang up') || msg.includes('econnreset') || msg.includes('timeout')) {
    return true;
  }

  return false;
}

/**
 * Per-account token-bucket rate limiter with shared adaptive cooldown.
 * Keeps requests smoothly under Gmail's 15,000 units/min/user ceiling (~250 units/sec)
 * and coordinates all concurrent workers if Google ever returns a quota error.
 */
export class QuotaLimiter {
  constructor({ unitsPerSecond = 150, burstUnits = 180, onCooldown = null } = {}) {
    this.unitsPerSecond = unitsPerSecond;
    this.minUnitsPerSecond = 60;
    this.burstUnits = burstUnits;
    this.tokens = burstUnits;
    this.lastRefill = Date.now();
    this.cooldownUntil = 0;
    this.consecutiveQuotaHits = 0;
    this.onCooldown = onCooldown;
    this._queue = Promise.resolve();
  }

  _refill() {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - this.lastRefill) / 1000);
    this.tokens = Math.min(this.burstUnits, this.tokens + elapsedSec * this.unitsPerSecond);
    this.lastRefill = now;
  }

  async acquire(cost, signal = null) {
    const waitTask = this._queue.then(async () => {
      while (true) {
        if (signal?.aborted) throw new Error('ABORTED');

        const now = Date.now();
        if (this.cooldownUntil > now) {
          const remainingMs = this.cooldownUntil - now;
          await sleep(remainingMs, signal);
          this.lastRefill = Date.now();
          this.tokens = 0;
          continue;
        }

        this._refill();
        if (this.tokens >= cost) {
          this.tokens -= cost;
          return;
        }

        const needed = cost - this.tokens;
        const waitMs = Math.max(25, Math.ceil((needed / this.unitsPerSecond) * 1000));
        await sleep(waitMs, signal);
      }
    });

    this._queue = waitTask.catch(() => {});
    return waitTask;
  }

  /**
   * Called when Google returns a quota/rate-limit error. Pauses ALL workers
   * on this account until the quota window recovers and slightly lowers pace.
   */
  triggerCooldown(err) {
    const now = Date.now();
    if (this.cooldownUntil > now + 2000) {
      return this.cooldownUntil - now;
    }

    this.consecutiveQuotaHits += 1;
    this.unitsPerSecond = Math.max(
      this.minUnitsPerSecond,
      Math.round(this.unitsPerSecond * 0.8)
    );

    const retryAfterHeader = Number(err?.response?.headers?.['retry-after'] || 0);
    const baseMs =
      retryAfterHeader > 0
        ? retryAfterHeader * 1000
        : Math.min(62000, 15000 * this.consecutiveQuotaHits);
    const delayMs = baseMs + Math.floor(Math.random() * 1500);

    this.cooldownUntil = now + delayMs;
    this.tokens = 0;
    this.onCooldown?.({
      delayMs,
      unitsPerSecond: this.unitsPerSecond,
      hits: this.consecutiveQuotaHits,
    });
    return delayMs;
  }

  noteSuccess() {
    if (this.consecutiveQuotaHits > 0 && Date.now() > this.cooldownUntil + 15000) {
      this.consecutiveQuotaHits = 0;
    }
  }
}

export async function withRetry(
  fn,
  {
    maxRetries = 6,
    maxQuotaRetries = 14,
    maxAuthRetries = 2,
    signal = null,
    limiter = null,
    cost = 5,
    onAuthError = null,
    onRetry = null,
  } = {}
) {
  let networkAttempts = 0;
  let quotaAttempts = 0;
  let authAttempts = 0;

  while (true) {
    if (signal?.aborted) throw new Error('ABORTED');
    if (limiter) {
      await limiter.acquire(cost, signal);
    }
    try {
      const result = await fn();
      limiter?.noteSuccess();
      return result;
    } catch (err) {
      if (signal?.aborted || err?.message === 'ABORTED') {
        throw new Error('ABORTED');
      }

      // Automatically refresh expired OAuth access tokens on HTTP 401 Invalid Credentials
      if (isAuthError(err) && onAuthError && authAttempts < maxAuthRetries) {
        authAttempts += 1;
        await onAuthError(err);
        continue;
      }

      if (isQuotaError(err)) {
        quotaAttempts += 1;
        if (quotaAttempts > maxQuotaRetries) {
          throw err;
        }
        const delayMs = limiter
          ? limiter.triggerCooldown(err)
          : Math.min(62000, 15000 * quotaAttempts) + Math.floor(Math.random() * 1500);
        onRetry?.({ attempt: quotaAttempts, delayMs, isQuota: true, err });
        await sleep(delayMs, signal);
        continue;
      }

      if (!isRetryableError(err) || networkAttempts >= maxRetries) {
        throw err;
      }
      const delayMs = Math.min(30000, 600 * Math.pow(2, networkAttempts)) + Math.floor(Math.random() * 500);
      networkAttempts += 1;
      onRetry?.({ attempt: networkAttempts, delayMs, isQuota: false, err });
      await sleep(delayMs, signal);
    }
  }
}

/**
 * Runs an async worker over `items` with bounded concurrency.
 * Automatically aborts all sibling workers if ANY worker throws an error or if
 * the parent AbortSignal fires, preventing zombie background workers.
 */
export async function mapWithConcurrency(items, concurrency, worker, signal = null) {
  const results = new Array(items.length);
  let cursor = 0;
  let firstError = null;

  const childController = new AbortController();
  const onParentAbort = () => childController.abort();
  if (signal) {
    if (signal.aborted) {
      throw new Error('ABORTED');
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  async function runner() {
    while (true) {
      if (childController.signal.aborted) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx], idx, childController.signal);
      } catch (err) {
        if (!firstError) {
          firstError = err;
          childController.abort();
        }
        return;
      }
    }
  }

  try {
    const count = Math.max(1, Math.min(concurrency, items.length || 1));
    await Promise.all(Array.from({ length: count }, () => runner()));
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
  }

  if (firstError) throw firstError;
  if (signal?.aborted) throw new Error('ABORTED');
  return results;
}

/**
 * Clean abstraction over the Google Gmail API v1 client with built-in per-user
 * quota pacing, adaptive cooldown, and automatic 401 OAuth token refresh.
 */
export class GmailClient {
  constructor(gmailApi, accountLabel = 'account', { onCooldown = null, limiter = null, forceRefresh = null } = {}) {
    this.api = gmailApi;
    this.accountLabel = accountLabel;
    this.forceRefresh = forceRefresh;
    this.limiter =
      limiter ||
      new QuotaLimiter({
        unitsPerSecond: 150,
        burstUnits: 180,
      });
    if (onCooldown) {
      this.setCooldownHandler(onCooldown);
    }
  }

  setCooldownHandler(fn) {
    this.limiter.onCooldown = fn ? (info) => fn({ account: this.accountLabel, ...info }) : null;
  }

  _call(cost, signal, fn) {
    return withRetry(fn, {
      signal,
      limiter: this.limiter,
      cost,
      onAuthError: this.forceRefresh,
    });
  }

  async getProfile(signal = null) {
    const res = await this._call(QUOTA_COST.getProfile, signal, () =>
      this.api.users.getProfile({ userId: 'me' })
    );
    return res.data;
  }

  async listLabels(signal = null) {
    const res = await this._call(QUOTA_COST.labelsList, signal, () =>
      this.api.users.labels.list({ userId: 'me' })
    );
    return res.data.labels || [];
  }

  async createLabel(name, { labelListVisibility = 'labelShow', messageListVisibility = 'show', color = null } = {}, signal = null) {
    const requestBody = {
      name,
      labelListVisibility,
      messageListVisibility,
    };
    if (color?.textColor && color?.backgroundColor) {
      requestBody.color = color;
    }
    const res = await this._call(QUOTA_COST.labelsCreate, signal, () =>
      this.api.users.labels.create({ userId: 'me', requestBody })
    );
    return res.data;
  }

  /**
   * Lists all message IDs matching `query` (paginated, up to 500 per page).
   */
  async listMessageIds({ query = '', includeSpamTrash = false, signal = null, onPage = null } = {}) {
    const ids = [];
    let pageToken = undefined;
    let pages = 0;

    do {
      if (signal?.aborted) throw new Error('ABORTED');
      const res = await this._call(QUOTA_COST.messagesList, signal, () =>
        this.api.users.messages.list({
          userId: 'me',
          q: query || undefined,
          includeSpamTrash,
          maxResults: 500,
          pageToken,
        })
      );
      const batch = res.data.messages || [];
      for (const m of batch) {
        ids.push(m.id);
      }
      pages += 1;
      pageToken = res.data.nextPageToken;
      onPage?.({ fetched: ids.length, pages, hasMore: Boolean(pageToken) });
    } while (pageToken);

    return ids;
  }

  async getMessageMetadata(msgId, signal = null) {
    const res = await this._call(QUOTA_COST.messagesGet, signal, () =>
      this.api.users.messages.get({
        userId: 'me',
        id: msgId,
        format: 'metadata',
        metadataHeaders: ['Message-ID', 'Subject', 'From', 'To', 'Date'],
      })
    );
    const data = res.data;
    const headers = extractHeadersMap(data.payload?.headers || []);
    const messageIdHeader = normalizeMessageId(headers['message-id']);
    const candidateKey = buildCandidateKey({
      messageId: messageIdHeader,
      from: headers.from,
      to: headers.to,
      date: headers.date,
      subject: headers.subject,
      sizeEstimate: data.sizeEstimate,
    });

    return {
      msgId: data.id,
      threadId: data.threadId,
      candidateKey,
      messageIdHeader,
      subject: normalizeHeaderValue(headers.subject),
      fromAddr: normalizeHeaderValue(headers.from),
      toAddr: normalizeHeaderValue(headers.to),
      dateHeader: normalizeHeaderValue(headers.date),
      internalDate: Number(data.internalDate || 0),
      sizeEstimate: Number(data.sizeEstimate || 0),
      labelIds: data.labelIds || [],
    };
  }

  async getMessageRaw(msgId, signal = null) {
    const res = await this._call(QUOTA_COST.messagesGet, signal, () =>
      this.api.users.messages.get({
        userId: 'me',
        id: msgId,
        format: 'raw',
      })
    );
    const data = res.data;
    if (!data.raw) {
      throw new Error(`Gmail returned empty raw body for message ${msgId}`);
    }
    return {
      msgId: data.id,
      threadId: data.threadId,
      labelIds: data.labelIds || [],
      internalDate: Number(data.internalDate || 0),
      sizeEstimate: Number(data.sizeEstimate || 0),
      rawBuffer: Buffer.from(data.raw, 'base64url'),
    };
  }

  /**
   * Inserts a raw RFC 5322 email (including all attachments, up to 150 MB) into
   * the destination Gmail mailbox using media upload, preserving labels and
   * original date headers.
   */
  async insertMessageRaw(rawBuffer, labelIds = [], signal = null) {
    const attemptInsert = async (internalDateSource) => {
      const res = await this._call(QUOTA_COST.messagesInsert, signal, () =>
        this.api.users.messages.insert({
          userId: 'me',
          internalDateSource,
          requestBody: {
            labelIds: labelIds.length ? labelIds : undefined,
          },
          media: {
            mimeType: 'message/rfc822',
            body: Readable.from([rawBuffer], { objectMode: false }),
          },
        })
      );
      return res.data;
    };

    try {
      return await attemptInsert('dateHeader');
    } catch (err) {
      const status = Number(err?.code || err?.response?.status || 0);
      const msg = String(err?.message || '').toLowerCase();
      if (status === 400 && (msg.includes('date') || msg.includes('header'))) {
        return await attemptInsert('receivedTime');
      }
      throw err;
    }
  }

  async modifyMessageLabels(msgId, { addLabelIds = [], removeLabelIds = [] }, signal = null) {
    if (!addLabelIds.length && !removeLabelIds.length) return null;
    const res = await this._call(QUOTA_COST.messagesModify, signal, () =>
      this.api.users.messages.modify({
        userId: 'me',
        id: msgId,
        requestBody: {
          addLabelIds: addLabelIds.length ? addLabelIds : undefined,
          removeLabelIds: removeLabelIds.length ? removeLabelIds : undefined,
        },
      })
    );
    return res.data;
  }

  async trashMessage(msgId, signal = null) {
    const res = await this._call(QUOTA_COST.messagesTrash, signal, () =>
      this.api.users.messages.trash({ userId: 'me', id: msgId })
    );
    return res.data;
  }

  async untrashMessage(msgId, signal = null) {
    const res = await this._call(QUOTA_COST.messagesUntrash, signal, () =>
      this.api.users.messages.untrash({ userId: 'me', id: msgId })
    );
    return res.data;
  }
}
