import assert from 'node:assert/strict';
import test from 'node:test';
import { accountAmount, accountSettings } from '../src/providers/account.mjs';
import { fetchBalance } from '../src/providers/weekly.mjs';

test('account settings accept a dotted JSON path and format a decimal balance', () => {
  assert.deepEqual(accountSettings({ field: 'data.available', currency: 'usd' }), {
    mode: 'account', field: 'data.available', currency: 'USD'
  });
  assert.deepEqual(accountAmount({ data: { available: '12.50' } }, {
    field: 'data.available', currency: 'USD'
  }), { display: '$12.50', kind: 'current' });
  assert.equal(accountAmount({ data: {} }, { field: 'data.available', currency: 'USD' }), null);
  assert.equal(accountAmount({ data: { available: '0' } }, {
    field: 'data.available', currency: 'USD'
  }).kind, 'zero');
  assert.throws(() => accountSettings({ field: 'data[0].balance', currency: 'USD' }));
});

test('account mode accepts success/code envelopes and sends one bearer request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/account');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    assert.equal(options.redirect, 'manual');
    return Response.json({ success: true, code: 0, data: { available: '12.50' } });
  });
  const result = await fetchBalance({
    url: 'https://example.invalid/account', name: '账户', mode: 'account',
    field: 'data.available', currency: 'USD'
  }, 'fixture-token', new AbortController().signal);
  assert.deepEqual(result, { display: '$12.50', kind: 'current' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('account mode rejects expired credentials and malformed amounts without exposing the token', async t => {
  let response = Response.json({ success: false, code: 401, message: 'fixture-token' }, { status: 200 });
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(() => fetchBalance({ url: 'https://example.invalid/account', mode: 'account', field: 'data.balance', currency: 'USD' }, 'fixture-token', new AbortController().signal), error => /凭证无效/.test(error.message) && !error.message.includes('fixture-token'));
  response = Response.json({ success: true, code: 0, data: { balance: 'not-a-number' } });
  await assert.rejects(() => fetchBalance({ url: 'https://example.invalid/account', mode: 'account', field: 'data.balance', currency: 'USD' }, 'fixture-token', new AbortController().signal), /有效金额/);

});
