import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseBalance, seatView, view } from '../src/providers/weekly.mjs';

const destination = { url: 'https://example.invalid/balance', name: '中转余额' };
const { keyForDestination } = await import('../src/providers/weekly.mjs');
const secretSlot = await keyForDestination(destination);
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('orca-plugin.json', root)));
const entry = new URL(manifest.contributes.panels[0].entry, root);
const html = readFileSync(entry, 'utf8');
const script = readFileSync(new URL(html.match(/<script[^>]* src="([^"]+)"/)[1], entry), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
const tones = { current: 'success', zero: 'warning', negative: 'danger', ledger: 'warning', config: 'warning', error: 'danger' };

// Shape the worker snapshot exactly as src/worker.mjs does, from real provider output.
function snapshot(state, seats = [], seatId = null) {
  return { ...state, destination, tone: tones[state.kind] ?? 'neutral', seats: seats.map(({ id, label }) => ({ id, label })), seatId };
}

class Element {
  value = '';
  textContent = '';
  type = '';
  children = [];
  handlers = {};
  dataset = {};
  attributes = {};
  constructor(doc) { this.doc = doc; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this.value = ''; }
  add(item) { this.children.push(item); }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() { this.doc.activeElement = this; }
  fire(type, extra = {}) { return this.handlers[type]({ preventDefault() {}, ...extra }); }
}
const text = element => element.textContent + element.children.map(text).join('');

function frame(initial) {
  const doc = { activeElement: null };
  const elements = {};
  for (const [tag, id] of html.matchAll(/<[^>]* id="([^"]+)"[^>]*>/g)) {
    elements[id] = new Element(doc);
    elements[id].hidden = /\shidden[\s>]/.test(tag);
    const type = tag.match(/ type="([^"]+)"/);
    if (type) elements[id].type = type[1];
  }
  const requests = [];
  const writes = [];
  const events = new Map();
  const model = parseBalance(fixture('multiple'));
  const ctx = {
    protection: 'os-keyring',
    state: initial ?? snapshot(seatView(model, null), model.seats)
  };
  const orca = {
    host: { async call(method, params) {
      if (method === 'secrets.protection') return { status: ctx.protection };
      assert.ok(['secrets.set', 'secrets.delete'].includes(method));
      writes.push([method, { ...params }]);
      return { ok: true };
    } },
    plugin: {
      async request(name, input) {
        requests.push([name, input]);
        if (ctx.fail?.(name, input)) throw new Error('unavailable');
        if (name === 'balance.configure') ctx.state = { ...ctx.state, destination: { ...input } };
        if (name === 'balance.selectSeat') ctx.state = snapshot(seatView(model, { id: input.id, confirmed: true }), model.seats, input.id);
        return ctx.state;
      },
      on(name, handler) { events.set(name, handler); }
    }
  };
  runInNewContext(script, {
    window: { orca }, URL, crypto: globalThis.crypto, TextEncoder,
    document: { getElementById: id => elements[id], createElement: () => new Element(doc), get activeElement() { return doc.activeElement; }, body: null },
    Option: class { constructor(label, value) { this.label = label; this.value = value; } }
  });
  const show = async state => { ctx.state = state; events.get('balance.changed')(); await settle(); };
  return { ctx, doc, elements, requests, writes, events, show };
}

test('panel entry resolves its assets, subscribes, refreshes and requires an explicit seat choice', async () => {
  assert.ok(readFileSync(new URL(html.match(/<link[^>]* href="([^"]+)"/)[1], entry)).length);
  const { elements, requests, ctx, show } = frame();
  await settle();
  assert.equal(elements.status.textContent, ctx.state.title);
  assert.match(elements.hint.textContent, /选择/);
  assert.equal(elements['amount-block'].hidden, true);
  assert.equal(elements.seat.children.length, 3);
  assert.equal(elements.seat.value, '');
  assert.equal(elements.choose.disabled, true);
  assert.equal(elements['seat-full'].hidden, true);
  elements.seat.value = '2103';
  elements.seat.fire('change');
  assert.equal(elements.choose.disabled, false);
  assert.match(elements['seat-full'].textContent, /租约 702 · 席位 1（ID 2103）/);
  await elements.choose.fire('click');
  const select = requests.find(([name]) => name === 'balance.selectSeat');
  assert.equal(select[1].id, '2103');
  assert.equal(elements.choose.disabled, true);
  assert.equal(elements.notice.textContent, '已切换到所选席位。');
  await elements.refresh.fire('click');
  assert.ok(requests.some(([name]) => name === 'balance.refresh'));
  await show(snapshot(seatView(parseBalance(fixture('empty')), null)));
  assert.equal(elements.status.textContent, '当前无有效席位');
  assert.match(elements.hint.textContent, /没有有效席位/);
  assert.ok(elements['seat-section'].hidden);
  assert.match(text(elements.details), /数据时间（北京时间）2034-05-06 17:08:07/);
});

test('everyday display shows 7d remaining, optional Beijing reset, seat and freshness from worker data', async () => {
  const body = fixture('current');
  body.as_of = new Date(Date.now() - 5 * 60_000).toISOString().replace('Z', '123Z');
  body.seats[0].windows['7d'].valid_until = body.seats[0].windows['7d'].resets_at = new Date(Date.now() + 864e5).toISOString();
  const model = parseBalance(body);
  const state = seatView(model, { id: model.seats[0].id, confirmed: true });
  assert.equal(state.short, '中转余额 · 7天 $43.7');
  const { elements, show } = frame(snapshot(state, model.seats, model.seats[0].id));
  await settle();
  assert.equal(elements.summary.dataset.tone, 'success');
  assert.equal(elements.summary.attributes['aria-busy'], 'false');
  assert.equal(elements.station.textContent, '中转余额');
  assert.equal(elements['amount-block'].hidden, false);
  assert.equal(elements.status.textContent, '7 天余额');
  assert.equal(elements['amount-label'].hidden, true, 'no duplicate heading under the 7 天余额 title');
  assert.equal(elements.amount.textContent, '$43.7');
  const details = text(elements.details);
  assert.ok(details.startsWith('账本总额$81.3账本有效至（北京时间）'), 'total, then validity, then reset');
  assert.match(details, /账本有效至（北京时间）\d{4}-\d\d-\d\d \d\d:\d\d:\d\d重置（北京时间）\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
  assert.ok(!details.includes('$43.7'), 'remaining is shown once, prominently');
  assert.match(details, /约 5 分钟前/);
  assert.doesNotMatch(details, /过时|5h|15\.3/);
  assert.match(details, /席位租约 701 · 席位 1（ID 2101）/);
  assert.equal(elements.hint.hidden, true);
  assert.equal(elements['seat-section'].hidden, true);
  assert.match(elements['key-state'].textContent, /已保存当前接口地址的 Key/);

  const pending = fixture('multiple');
  pending.as_of = new Date(Date.now() - 30 * 60_000).toISOString();
  const multiple = parseBalance(pending);
  await show(snapshot(seatView(multiple, { id: '2102', confirmed: true }), multiple.seats, '2102'));
  assert.equal(elements['amount-label'].textContent, '旧账本剩余');
  assert.equal(elements['amount-label'].hidden, false);
  assert.equal(elements.amount.textContent, '$51.4');
  assert.match(text(elements.details), /^旧账本总额\$81\.3旧账本有效至（北京时间）2034-05-06 17:00:00旧账本重置（北京时间）2034-05-06 17:00:00/);
  assert.match(text(elements.details), /约 30 分钟前 · 可能已过时/);
  assert.match(elements.hint.textContent, /旧账本/);

  await show(snapshot(seatView(multiple, { id: '2103', confirmed: true }), multiple.seats, '2103'));
  assert.equal(elements['amount-block'].hidden, true);
  assert.match(text(elements.details), /^席位配置总额\$64\.4数据时间/);
  assert.doesNotMatch(text(elements.details), /重置|有效至/);
  assert.match(elements.hint.textContent, /首份账本/);

  // A local clock behind the server keeps the absolute Beijing time and omits the relative age.
  const ahead = fixture('empty');
  ahead.as_of = new Date(Date.now() + 10 * 60_000).toISOString();
  await show(snapshot(seatView(parseBalance(ahead), null)));
  assert.match(text(elements.details), /^数据时间（北京时间）\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
});

test('error, unconfigured and loading states never show a stale amount', async () => {
  const { elements, show } = frame();
  await settle();
  await show(snapshot(view('error', '查询失败', 'HTTP 401 · 模型 Key 无效，请重新配置。')));
  assert.equal(elements.summary.dataset.tone, 'danger');
  assert.equal(elements.status.textContent, 'HTTP 401 · 模型 Key 无效，请重新配置。');
  assert.equal(elements['amount-block'].hidden, true);
  assert.equal(elements.details.children.length, 0);
  assert.match(elements.hint.textContent, /未显示金额/);
  assert.equal(elements['key-state'].hidden, true);
  await show(snapshot(view('unconfigured', '未配置', '请在中转余额面板保存模型 Key。')));
  assert.equal(elements['key-state'].textContent, '尚未保存当前接口地址的 Key。');
  assert.equal(elements.remove.disabled, true);
  assert.equal(elements.settings.open, true, 'unfinished setup opens the settings');
  assert.equal(elements.refresh.hidden, true, 'first-run path points to setup, not refresh');
  assert.equal(elements['platform-empty'].hidden, false);
  await show(snapshot(view('loading', '查询中', '正在读取余额。')));
  assert.equal(elements.summary.attributes['aria-busy'], 'true');
  assert.equal(elements['amount-block'].hidden, true);
});

test('password input writes directly to encrypted host storage and never sends a key over panel RPC', async () => {
  assert.match(html, /id="model-key" type="password"/);
  const { elements, requests, writes, doc } = frame();
  await settle();
  const secret = 'fixture-panel-placeholder';
  elements['model-key'].value = secret;
  elements['model-key'].fire('input');
  elements.reveal.fire('click');
  assert.equal(elements['model-key'].type, 'text');
  assert.equal(elements.reveal.attributes['aria-pressed'], 'true');
  await elements.credentials.fire('submit');
  assert.equal(elements['model-key'].value, '');
  assert.equal(elements['model-key'].type, 'password');
  assert.equal(elements.reveal.attributes['aria-pressed'], 'false');
  await settle();
  assert.deepEqual(writes, [['secrets.set', { key: secretSlot, value: secret }]]);
  assert.equal(elements.save.disabled, true);
  assert.match(elements.notice.textContent, /已保存/);

  elements.remove.fire('click');
  assert.equal(elements['remove-confirm'].hidden, false);
  assert.equal(doc.activeElement, elements['remove-yes']);
  assert.equal(writes.length, 1, 'opening the confirmation does not delete');
  await elements['remove-yes'].fire('click');
  assert.deepEqual(writes.at(-1), ['secrets.delete', { key: secretSlot }]);
  assert.equal(elements['remove-confirm'].hidden, true);
  assert.equal(elements.notice.textContent, '当前接口地址的密钥已删除。');
  assert.equal(requests.filter(([name]) => name === 'balance.credentialsChanged').length, 2);
  assert.ok(!JSON.stringify(requests).includes(secret));
  assert.ok(!elements.notice.textContent.includes(secret));
});

test('delete confirmation can be cancelled with Escape or the cancel button and returns focus', async () => {
  const { elements, writes, doc } = frame();
  await settle();
  elements.remove.fire('click');
  elements['remove-confirm'].fire('keydown', { key: 'Escape' });
  assert.equal(elements['remove-confirm'].hidden, true);
  assert.equal(doc.activeElement, elements.remove);
  elements.remove.fire('click');
  elements['remove-no'].fire('click');
  assert.equal(elements['remove-confirm'].hidden, true);
  assert.equal(doc.activeElement, elements.remove);
  assert.equal(elements['remove-yes'].fire('click'), undefined);
  await settle();
  assert.deepEqual(writes, []);
});

test('the panel clears the password and gives actionable feedback next to the field when OS protection is unavailable', async () => {
  const { ctx, elements, writes, requests } = frame();
  await settle();
  ctx.protection = 'unavailable';
  elements['model-key'].value = 'fixture-placeholder';
  elements['model-key'].fire('input');
  await elements.credentials.fire('submit');
  await settle();
  assert.match(elements['key-error'].textContent, /加密存储不可用.*未保存/);
  assert.equal(elements['key-error'].hidden, false);
  assert.equal(elements['model-key'].attributes['aria-invalid'], 'true');
  assert.equal(elements.notice.textContent, '');
  assert.equal(elements['model-key'].value, '');
  assert.deepEqual(writes, []);
  assert.ok(!requests.some(([name]) => name === 'balance.credentialsChanged'));
  elements['model-key'].value = 'x';
  elements['model-key'].fire('input');
  assert.equal(elements['key-error'].hidden, true);
  assert.equal(elements['model-key'].attributes['aria-invalid'], undefined);
});

test('a key containing inner whitespace is rejected before touching secure storage', async () => {
  const { elements, writes, requests } = frame();
  await settle();
  elements['model-key'].value = 'fixture part';
  elements['model-key'].fire('input');
  await elements.credentials.fire('submit');
  await settle();
  assert.match(elements['key-error'].textContent, /空格/);
  assert.ok(!elements['key-error'].textContent.includes('fixture'));
  assert.deepEqual(writes, []);
  assert.ok(!requests.some(([name]) => name === 'balance.credentialsChanged'));
});


test('the settings form persists the chosen account field and currency', async () => {
  const { elements, requests } = frame();
  await settle();
  assert.equal(elements['account-settings'].hidden, true);
  elements['query-mode'].value = 'account';
  elements['query-mode'].fire('change');
  assert.equal(elements['account-settings'].hidden, false);
  await elements.destination.fire('submit');
  assert.match(elements['destination-error'].textContent, /余额字段/);
  assert.ok(!requests.some(([name]) => name === 'balance.configure'));
  elements['balance-field'].value = 'data.available';
  elements['balance-currency'].value = 'usd';
  await elements.destination.fire('submit');
  const [, configured] = requests.find(([name]) => name === 'balance.configure');
  assert.deepEqual({ ...configured }, { ...destination, mode: 'account', field: 'data.available', currency: 'USD' });
  assert.equal(elements['query-mode'].value, 'account');
  assert.equal(elements['balance-field'].value, 'data.available');
});


test('monthly fields round-trip through the settings form', async () => {
  const { elements, requests } = frame();
  await settle();
  elements['query-mode'].value = 'subscription';
  elements['query-mode'].fire('change');
  assert.equal(elements['subscription-settings'].hidden, false);
  assert.equal(elements['account-field-row'].hidden, true);
  const fields = { 'list-field': 'data.cards', 'remaining-field': 'wallet.available', 'plan-field': 'product.title',
    'status-field': 'state', 'active-value': 'enabled', 'monthly-match': '月卡', 'days-field': 'product.days' };
  for (const [id, value] of Object.entries(fields)) elements['subscription-' + id].value = value;
  await elements.destination.fire('submit');
  const [, config] = requests.find(([name]) => name === 'balance.configure');
  assert.deepEqual({ ...config }, { ...destination, mode: 'subscription', currency: 'USD', listField: 'data.cards',
    remainingField: 'wallet.available', planField: 'product.title', statusField: 'state', activeValue: 'enabled',
    monthlyMatch: '月卡', daysField: 'product.days' });
});

test('a failed platform switch keeps the key and actions bound to the platform on screen', async () => {
  const rows = [{ id: 'primary', short: '主账号' }, { id: 'second', short: '备用（同一地址）' }];
  const { ctx, elements, requests, writes } = frame({ ...snapshot(view('current', '$4.00', '余额')), profileId: 'primary', platforms: rows });
  await settle();
  ctx.fail = (name, input) => name === 'balance.snapshot' && input?.profileId === 'second';
  await elements['platform-list'].children[1].fire('click');
  assert.match(elements.notice.textContent, /读取平台失败/);
  ctx.fail = null;
  elements['model-key'].value = 'fixture-panel-placeholder';
  elements['model-key'].fire('input');
  await elements.credentials.fire('submit');
  assert.deepEqual(writes, [['secrets.set', { key: secretSlot, value: 'fixture-panel-placeholder' }]]);
  const [, changed] = requests.find(([name]) => name === 'balance.credentialsChanged');
  assert.equal(changed.profileId, 'primary');
  await elements.refresh.fire('click');
  assert.equal(requests.findLast(([name]) => name === 'balance.refresh')[1].profileId, 'primary');
});

test('the overview lists all balances and adding a platform keeps the original entry', async () => {
  const rows = [
    { id: 'primary', name: '主账号', short: '主账号 · 7天 $4.00', tone: 'success' },
    { id: 'second', name: '备用', short: '备用 · 余额 $2.50', tone: 'danger' }
  ];
  const { elements, requests } = frame({ ...snapshot(view('current', '$4.00', '余额')), profileId: 'primary', platforms: rows });
  await settle();
  const buttons = elements['platform-list'].children;
  assert.deepEqual(buttons.map(button => button.children.find(c => c.className === 'name').textContent), ['主账号', '备用']);
  assert.deepEqual(buttons.map(button => button.children.find(c => c.className === 'value').textContent), ['7天 $4.00', '余额 $2.50']);
  assert.deepEqual(buttons.map(button => button.attributes['aria-pressed']), ['true', 'false']);
  assert.match(text(buttons[1]), /异常/, 'error state is spelled out, not colour only');
  assert.doesNotMatch(text(buttons[0]), /异常|注意/);
  assert.equal(elements['platform-empty'].hidden, true);
  assert.equal(elements.settings.open, undefined, 'settings stay folded in daily use');
  elements['add-platform'].fire('click');
  assert.equal(elements.settings.open, true, 'adding a platform opens the setup form');
  assert.equal(elements['destination-url'].value, '');
  assert.equal(elements['model-key'].disabled, true);
  elements['destination-url'].value = 'https://example.invalid/new';
  elements['destination-url'].fire('input');
  await elements.destination.fire('submit');
  assert.ok(requests.some(([name, input]) => name === 'balance.add' && input.url === 'https://example.invalid/new'));
  assert.ok(!requests.some(([name]) => name === 'balance.configure'));
});
