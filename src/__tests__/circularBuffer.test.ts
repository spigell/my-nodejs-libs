import test from 'node:test';
import assert from 'node:assert/strict';

import { CircularBuffer } from '../app/circularBuffer.js';

void test('CircularBuffer overwrites the oldest item in O(1) style order', () => {
  const buffer = new CircularBuffer<number>(3);

  buffer.add(1);
  buffer.add(2);
  buffer.add(3);
  buffer.add(4);

  assert.equal(buffer.size(), 3);
  assert.deepEqual(buffer.getLast(), [2, 3, 4]);
  assert.deepEqual(buffer.getLast(2), [3, 4]);
});

void test('CircularBuffer returns stored undefined items', () => {
  const buffer = new CircularBuffer<number | undefined>(3);

  buffer.add(1);
  buffer.add(undefined);
  buffer.add(3);

  assert.deepEqual(buffer.getLast(), [1, undefined, 3]);
  assert.deepEqual(buffer.getLast(2), [undefined, 3]);

  buffer.add(undefined);

  assert.equal(buffer.size(), 3);
  assert.deepEqual(buffer.getLast(), [undefined, 3, undefined]);
});

void test('CircularBuffer requires a positive finite integer capacity', () => {
  for (const maxSize of [-1, 0, 0.5, 1.5, NaN, Infinity, -Infinity]) {
    assert.throws(() => new CircularBuffer<number>(maxSize), /positive finite integer/i);
  }

  assert.equal(new CircularBuffer<number>(1).size(), 0);
});

void test('CircularBuffer getLast rejects non-integer counts', () => {
  const buffer = new CircularBuffer<number>(3);

  buffer.add(1);
  buffer.add(2);
  buffer.add(3);

  for (const count of [1.5, 0.5, -0.5, NaN, Infinity, -Infinity]) {
    assert.throws(() => buffer.getLast(count), /finite integer/i);
  }

  assert.deepEqual(buffer.getLast(), [1, 2, 3]);
  assert.deepEqual(buffer.getLast(0), []);
  assert.deepEqual(buffer.getLast(5), [1, 2, 3]);
  assert.deepEqual(buffer.getLast(-1), []);
});
