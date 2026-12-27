import test from 'node:test';
import assert from 'node:assert/strict';
import { ocKeyOrder, ocSyncTarget, mergeOcAccounts } from '../index.js';

const account = (id, key, extra = {}) => ({ id, key, label: id, email: id + '@example.com', ...extra });
const pool = (accounts, state = {}, extra = {}) => ({ accounts, activeId: accounts[0] ? accounts[0].id : '', state, autoRotate: true, activeLockAt: 0, ...extra });
const routed = (key, at, duration_ms = 1000) => ({ status: 200, key_id: key.slice(-8), time: new Date(at).toISOString(), duration_ms });

test('ocKeyOrder puts the manually selected account first even when its stored state is quota', () => {
  const a = account('a', 'oc_sk_aaaaaaaa');
  const b = account('b', 'oc_sk_bbbbbbbb');
  const p = pool([a, b], { a: { kind: 'usable' }, b: { kind: 'quota' } }, { activeId: 'b' });
  assert.deepEqual(ocKeyOrder(p, b), [b.key, a.key]);
});

test('ocKeyOrder falls back to health order after the selected account', () => {
  const a = account('a', 'oc_sk_aaaaaaaa');
  const b = account('b', 'oc_sk_bbbbbbbb');
  const c = account('c', 'oc_sk_cccccccc');
  const p = pool([a, b, c], { a: { kind: 'usable' }, b: { kind: 'quota' }, c: { kind: 'network' } }, { activeId: 'b' });
  assert.deepEqual(ocKeyOrder(p, b), [b.key, a.key, c.key]);
});

test('ocSyncTarget ignores a success that started before the manual selection', () => {
  const a = account('a', 'oc_sk_aaaaaaaa');
  const b = account('b', 'oc_sk_bbbbbbbb');
  const p = pool([a, b], { a: { kind: 'usable' }, b: { kind: 'usable' } }, { activeId: 'b', activeLockAt: 10000 });
  assert.equal(ocSyncTarget(p, routed(a.key, 11000, 5000), 12000), null);
  assert.equal(ocSyncTarget(p, routed(a.key, 16000, 1000), 16100).id, 'a');
});

test('ocSyncTarget respects the auto-rotate switch and stale log window', () => {
  const a = account('a', 'oc_sk_aaaaaaaa');
  const p = pool([a], {}, { activeId: 'a' });
  assert.equal(ocSyncTarget({ ...p, autoRotate: false }, routed(a.key, 10000, 1000), 11000), null);
  assert.equal(ocSyncTarget(p, routed(a.key, 10000, 1000), 200000), null);
  assert.equal(ocSyncTarget(p, routed(a.key, 10000, 1000), 11000).id, 'a');
});

test('mergeOcAccounts appends only new keys and preserves the active account', () => {
  const keep = account('keep', 'oc_sk_keepkeep');
  const p = pool([keep], { keep: { kind: 'usable' } }, { activeId: 'keep' });
  const r = mergeOcAccounts(p, [
    { key: ' oc_sk_keepkeep ' },
    { key: 'oc_sk_newnew1', email: 'new@example.com' },
    { key: 'oc_sk_newnew1' },
    { key: 'short' },
    { key: 'bad key with space' },
  ], 1234567890);
  assert.deepEqual(r, { added: 1, skipped: 2, invalid: 2 });
  assert.equal(p.accounts.length, 2);
  assert.equal(p.activeId, 'keep');
  assert.equal(p.state.keep.kind, 'usable');
  assert.equal(p.accounts[1].email, 'new@example.com');
  assert.equal(p.accounts[1].addedAt, 1234567890);
});

test('mergeOcAccounts keeps ids unique when called twice in the same millisecond', () => {
  const p = pool([], {}, { activeId: '' });
  mergeOcAccounts(p, [{ key: 'oc_sk_first111' }], 1000);
  mergeOcAccounts(p, [{ key: 'oc_sk_second22' }], 1000);
  assert.equal(p.accounts.length, 2);
  assert.notEqual(p.accounts[0].id, p.accounts[1].id);
});
