import test from 'node:test';
import assert from 'node:assert/strict';

import { toError } from '../utils/errors.js';

void test('toError returns Error inputs unchanged', () => {
  const error = new TypeError('boom');
  assert.equal(toError(error), error);
});

void test('toError wraps non-Error inputs using String()', () => {
  const result = toError(42);
  assert.ok(result instanceof Error);
  assert.equal(result.message, '42');
  assert.equal(toError({ a: 1 }).message, '[object Object]');
});
