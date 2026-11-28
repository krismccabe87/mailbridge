import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QuotaLimiter,
  isAuthError,
  isQuotaError,
  isRetryableError,
  mapWithConcurrency,
  withRetry,
} from '../src/gmail-client.js';

test('isQuotaError detects Gmail Total Query Cost / Units per minute per user errors', () => {
  const realGoogleErr = new Error(
    "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of service 'gmail.googleapis.com' for consumer 'project_number:123456789012'."
  );
  realGoogleErr.code = 429;
  assert.equal(isQuotaError(realGoogleErr), true);
  assert.equal(isRetryableError(realGoogleErr), true);

  // Even if Google returns HTTP 403 with quota text
  const err403 = new Error("Quota exceeded for quota metric 'Total Query Cost'");
  err403.code = 403;
  assert.equal(isQuotaError(err403), true);

  // Non-quota 400 error should NOT be treated as quota/retryable
  const err400 = new Error('Invalid label ID');
  err400.code = 400;
  assert.equal(isQuotaError(err400), false);
  assert.equal(isRetryableError(err400), false);
});

test('QuotaLimiter paces requests smoothly and backs off on quota hit', async () => {
  let cooldownEvents = 0;
  const limiter = new QuotaLimiter({
    unitsPerSecond: 200,
    burstUnits: 10,
    onCooldown: () => {
      cooldownEvents += 1;
    },
  });

  // First 10 units are immediate from burst
  await limiter.acquire(5);
  await limiter.acquire(5);

  // Trigger cooldown with tiny synthetic retry-after to verify pacing reduction
  const delayMs = limiter.triggerCooldown({ response: { headers: { 'retry-after': '1' } } });
  assert.ok(delayMs >= 1000);
  assert.equal(cooldownEvents, 1);
  assert.ok(limiter.unitsPerSecond < 200, 'Should gently step down unitsPerSecond after a quota hit');
});

test('withRetry retries quota errors using limiter cooldown and succeeds once recovered', async () => {
  let calls = 0;
  let cooldownCalls = 0;
  const fastLimiter = {
    async acquire() {},
    triggerCooldown() {
      cooldownCalls += 1;
      return 20;
    },
    noteSuccess() {},
  };

  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) {
        const e = new Error("Quota exceeded for quota metric 'Total Query Cost'");
        e.code = 429;
        throw e;
      }
      return 'recovered';
    },
    { limiter: fastLimiter, cost: 5 }
  );

  assert.equal(result, 'recovered');
  assert.equal(calls, 3);
  assert.equal(cooldownCalls, 2);
});

test('withRetry auto-refreshes expired OAuth tokens on 401 Invalid Credentials', async () => {
  let calls = 0;
  let refreshes = 0;
  const err401 = new Error('Invalid Credentials');
  err401.code = 401;
  assert.equal(isAuthError(err401), true);

  const res = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw err401;
      return 'ok-after-refresh';
    },
    {
      onAuthError: async () => {
        refreshes += 1;
      },
    }
  );

  assert.equal(res, 'ok-after-refresh');
  assert.equal(refreshes, 1);
  assert.equal(calls, 2);
});

test('mapWithConcurrency aborts all sibling workers immediately when one worker fails', async () => {
  let siblingAborted = false;
  let processedAfterFailure = 0;

  await assert.rejects(
    () =>
      mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item, _idx, workerSignal) => {
        if (item === 1) {
          throw new Error('Fatal failure');
        }
        if (item === 2) {
          await new Promise((resolve) => {
            if (workerSignal.aborted) {
              siblingAborted = true;
              resolve();
              return;
            }
            workerSignal.addEventListener('abort', () => {
              siblingAborted = true;
              resolve();
            });
            setTimeout(resolve, 200);
          });
          return;
        }
        processedAfterFailure += 1;
      }),
    /Fatal failure/
  );

  assert.equal(siblingAborted, true, 'Sibling worker must receive abort signal');
  assert.equal(processedAfterFailure, 0, 'No remaining items should start after fatal failure');
});
