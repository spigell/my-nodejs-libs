import test from 'node:test';
import assert from 'node:assert/strict';

import { RetryError, simple } from '../utils/retry.js';

void test('simple rejects invalid retry counts before calling the function', async () => {
  for (const retries of [0, -1, NaN, Infinity, -Infinity, 1.5]) {
    let calls = 0;

    await assert.rejects(
      () =>
        simple(() => {
          calls++;
          return Promise.resolve('ok');
        }, retries),
      /The number of retries must be a positive finite integer\./,
    );
    assert.equal(calls, 0);
  }
});

void test('simple retries with exponential backoff and returns attempt count', async (t) => {
  let attempts = 0;
  const delays: number[] = [];

  t.mock.method(globalThis, 'setTimeout', ((
    callback: (...args: unknown[]) => void,
    delay?: number,
  ) => {
    delays.push(delay ?? 0);
    callback();
    return { ref() {}, unref() {} } as NodeJS.Timeout;
  }) as typeof setTimeout);

  const result = await simple(
    () => {
      attempts++;
      if (attempts < 3) {
        return Promise.reject(new Error(`fail ${attempts}`));
      }
      return Promise.resolve('ok');
    },
    3,
    5,
  );

  assert.deepEqual(result, { result: 'ok', tries: 3 });
  assert.deepEqual(delays, [5, 10]);
});

void test('simple caps backoff at the maximum Node timer delay', async (t) => {
  let attempts = 0;
  const delays: number[] = [];

  t.mock.method(globalThis, 'setTimeout', ((
    callback: (...args: unknown[]) => void,
    delay?: number,
  ) => {
    delays.push(delay ?? 0);
    callback();
    return { ref() {}, unref() {} } as NodeJS.Timeout;
  }) as typeof setTimeout);

  const maxTimerDelay = 2 ** 31 - 1;
  const retries = 1100;

  const result = await simple(
    () => {
      attempts++;
      if (attempts < retries) {
        return Promise.reject(new Error(`fail ${attempts}`));
      }
      return Promise.resolve('ok');
    },
    retries,
    1_000_000_000,
  );

  assert.deepEqual(result, { result: 'ok', tries: retries });
  assert.equal(delays.length, retries - 1);
  assert.deepEqual(delays.slice(0, 3), [
    1_000_000_000,
    2_000_000_000,
    maxTimerDelay,
  ]);
  for (const delay of delays) {
    assert.ok(Number.isFinite(delay));
    assert.ok(delay <= maxTimerDelay);
  }
  assert.equal(delays.at(-1), maxTimerDelay);
});

void test('simple wraps the last error in RetryError', async () => {
  await assert.rejects(
    () => simple(async () => Promise.reject(new Error('boom')), 2, 1),
    (error: unknown) => {
      assert.ok(error instanceof RetryError);
      assert.equal(error.attempts, 2);
      assert.equal(error.lastError.message, 'boom');
      return true;
    },
  );
});

void test('simple rejects invalid delays before calling the function', async () => {
  for (const delay of [-1, -0.5, NaN, Infinity, -Infinity]) {
    let calls = 0;

    await assert.rejects(
      () =>
        simple(
          () => {
            calls++;
            return Promise.resolve('ok');
          },
          3,
          delay,
        ),
      /The retry delay must be a non-negative finite number\./,
    );
    assert.equal(calls, 0);
  }
});

void test('simple accepts a zero delay', async () => {
  let attempts = 0;

  const result = await simple(
    () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(new Error('fail'));
      }
      return Promise.resolve('ok');
    },
    3,
    0,
  );

  assert.deepEqual(result, { result: 'ok', tries: 2 });
});
