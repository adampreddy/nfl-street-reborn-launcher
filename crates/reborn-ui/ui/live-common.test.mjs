import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seatLayout } from './live-common.js';

// 09-30 (Adam): no false "CPU". The same rule as the backend's live-render.js seatLayout and the Live bot's model.js.
test('seatLayout: both seats known keep their positions on their own sides', () => {
  assert.deepEqual(seatLayout([{ seat: 1 }, { seat: 0 }], 2), { boxSide: [1, 0], seatOfBox: [0, 1], confirmed: true });
});

test('seatLayout: a matchmade game (two seats) with one side known pigeonholes the other seat -- never CPU', () => {
  assert.deepEqual(seatLayout([{ seat: null }, { seat: 0 }], 2), { boxSide: [1, 0], seatOfBox: [0, 1], confirmed: true });
  assert.deepEqual(seatLayout([{ seat: 1 }, { seat: null }], 2), { boxSide: [1, 0], seatOfBox: [0, 1], confirmed: true });
});

test('seatLayout: CPU only when there are fewer human seats than sides', () => {
  assert.deepEqual(seatLayout([{ seat: null }, { seat: 0 }], 1), { boxSide: [1, 0], seatOfBox: [0, null], confirmed: true });
  assert.deepEqual(seatLayout([{ seat: null }, { seat: null }], 0), { boxSide: [0, 1], seatOfBox: [null, null], confirmed: true });
});

test('seatLayout: neither side known shows the seats by position, no side claimed, unconfirmed', () => {
  assert.deepEqual(seatLayout([{ seat: null }, { seat: null }], 2), { boxSide: [null, null], seatOfBox: [0, 1], confirmed: false });
  assert.deepEqual(seatLayout([{ seat: null }, { seat: null }], 1), { boxSide: [null, null], seatOfBox: [0, null], confirmed: false });
});

test('seatLayout: no sides array (pre-ports data) is the legacy raw-position layout', () => {
  assert.deepEqual(seatLayout(null, 2), { boxSide: [null, null], seatOfBox: [0, 1], confirmed: true });
  assert.deepEqual(seatLayout([], 2), { boxSide: [null, null], seatOfBox: [0, 1], confirmed: true });
});
