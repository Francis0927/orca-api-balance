const byId = id => document.getElementById(id);
const api = window.orca;
const picker = byId('seat');
const urlInput = byId('destination-url');
const nameInput = byId('destination-name');
const modeInput = byId('query-mode');
const fieldInput = byId('balance-field');
const currencyInput = byId('balance-currency');
const destinationError = byId('destination-error');
const keyInput = byId('model-key');
const reveal = byId('reveal');
const keyError = byId('key-error');
const confirmBox = byId('remove-confirm');
const notice = byId('notice');
const summary = byId('summary');
const STALE_MS = 20 * 60_000; // Two missed 10-minute polls.
const DEFAULT_DISPLAY_NAME = '中转余额';
const pathPattern = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/;

// Kinds in which the worker read a stored Key and the interface answered.
const keyVerified = new Set(['current', 'zero', 'negative', 'ledger', 'config', 'unknown', 'empty', 'choose', 'missing']);
const hints = {
  loading: '正在查询，请稍候。',
  unconfigured: '先保存 HTTPS 余额接口地址，再为该地址保存 Key。',
  choose: '查到多个席位，请在下方选择要显示的席位。',
  missing: '状态栏不会自动切换席位，请在下方重新确认。',
  empty: '查询成功，当前没有有效席位。获得席位后点击“立即刷新”。',
  ledger: '新账本尚未生成，金额和重置时间均来自旧账本。稍后刷新可获取新账本。',
  config: '服务器仅有席位配置，首份账本的剩余金额尚不可用，请稍后刷新。',
  unknown: '为避免误导，未显示金额。请稍后刷新；持续出现时可能是接口格式已变化。',
  error: '未显示金额。按上方原因处理后点击“立即刷新”。'
};

class Shown extends Error {}
let state = null;
let busy = false;
let confirming = false;
let shownSeat = null;
let readNumber = 0;
let destinationDirty = false;
let profileId;
let adding = false;

function target(input = {}, id = profileId) {
  return id ? { ...input, profileId: id } : input;
}

function age(utc) {
  const time = typeof utc === 'string' ? Date.parse(utc.replace(/(\.\d{3})\d+Z$/, '$1Z')) : NaN;
  if (!Number.isFinite(time)) return null;
  const ms = Date.now() - time;
  if (ms < -60_000) return null; // The local clock is behind the server; do not guess.
  const minutes = Math.floor(Math.max(ms, 0) / 60_000);
  const text = minutes < 1 ? '不到 1 分钟前'
    : minutes < 60 ? `约 ${minutes} 分钟前`
    : minutes < 1440 ? `约 ${Math.floor(minutes / 60)} 小时前`
    : `约 ${Math.floor(minutes / 1440)} 天前`;
  const stale = ms > STALE_MS;
  return { text: stale ? `${text} · 可能已过时，可立即刷新` : text, stale };
}

function normalizeDestination(value) {
  const rawUrl = typeof value?.url === 'string' ? value.url.trim() : '';
  if (!rawUrl) throw new Shown('请输入 HTTPS 余额接口地址。');
  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { throw new Shown('余额接口地址格式无效。'); }
  if (parsed.protocol !== 'https:') throw new Shown('余额接口必须使用 HTTPS。');
  if (parsed.username || parsed.password) throw new Shown('余额接口地址不能包含用户名或密码。');
  if (parsed.hash) throw new Shown('余额接口地址不能包含片段。');
  const rawName = typeof value?.name === 'string' ? value.name.trim() : '';
  if (rawName.length > 80 || /[\u0000-\u001f\u007f]/.test(rawName)) throw new Shown('显示名称格式无效。');
  return { url: parsed.href, name: rawName || DEFAULT_DISPLAY_NAME };
}

// Must match keyForDestination in src/providers/weekly.mjs. `owner` is the profile of the
// snapshot that supplied `destination`, so a key is never stored under another profile's slot.
async function keyForDestination(destination, owner) {
  if (!globalThis.crypto?.subtle) throw new Shown('当前环境无法为接口地址创建密钥隔离区。');
  const scoped = owner && owner !== 'primary' ? `${owner}\n${destination.url}` : destination.url;
  const bytes = new TextEncoder().encode(scoped);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const suffix = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  return `balance-key-${suffix}`;
}

function renderDetails() {
  const facts = state?.facts ?? {};
  const details = byId('details');
  details.replaceChildren();
  const add = (label, value, extra) => {
    if (!value) return;
    const term = document.createElement('dt');
    const data = document.createElement('dd');
    term.textContent = label;
    data.textContent = value;
    if (extra) data.append(extra);
    details.append(term, data);
  };
  const old = state?.kind === 'ledger' ? '旧账本' : '';
  add(facts.totalLabel, facts.total);
  add(`${old || '账本'}有效至（北京时间）`, facts.validUntil);
  add(`${old}重置（北京时间）`, facts.reset);
  const fresh = age(facts.asOfUtc);
  let note;
  if (fresh) {
    note = document.createElement('span');
    note.className = 'age';
    note.textContent = fresh.text;
    if (fresh.stale) note.dataset.stale = '';
  }
  add('数据时间（北京时间）', facts.asOf, note);
  add('席位', facts.seat);
  add('状态栏', facts.statusBar);
}

function hasSavedDestination() {
  return !!state?.destination && !destinationDirty;
}

function controls() {
  const configured = hasSavedDestination();
  byId('add-platform').disabled = busy || adding || !state;
  byId('refresh-all').disabled = busy || !state?.platforms?.length;
  byId('delete-platform').hidden = !configured;
  byId('delete-platform').disabled = busy;
  byId('show-in-bar').disabled = busy;
  byId('refresh').disabled = busy || adding;
  // Nothing to refresh until an address and its key are saved; the hint points to setup instead.
  byId('refresh').hidden = !state || state.kind === 'unconfigured';
  urlInput.disabled = busy;
  nameInput.disabled = busy;
  modeInput.disabled = fieldInput.disabled = currencyInput.disabled = busy;
  for (const input of [
    byId('subscription-list-field'), byId('subscription-remaining-field'), byId('subscription-plan-field'),
    byId('subscription-status-field'), byId('subscription-monthly-match'), byId('subscription-active-value'), byId('subscription-days-field')
  ]) input.disabled = busy;
  byId('account-settings').hidden = modeInput.value === 'weekly';
  byId('account-field-row').hidden = modeInput.value !== 'account';
  byId('subscription-settings').hidden = modeInput.value !== 'subscription';
  byId('save-destination').disabled = busy || !urlInput.value.trim();
  keyInput.disabled = busy || !configured;
  reveal.disabled = busy || !configured;
  byId('save').disabled = busy || !configured || !keyInput.value.trim();
  byId('remove').disabled = busy || confirming || !configured || state?.kind === 'unconfigured';
  byId('remove-yes').disabled = busy;
  byId('remove-no').disabled = busy;
  picker.disabled = busy;
  byId('choose').disabled = busy || !picker.value || picker.value === shownSeat;
  summary.setAttribute('aria-busy', String(busy || !state || state.kind === 'loading'));
  const chosen = state?.seats.find(seat => seat.id === picker.value);
  const full = byId('seat-full');
  full.hidden = !chosen;
  full.textContent = chosen ? `已选：${chosen.label}` : '';
}

function renderDestination(next) {
  if (destinationDirty) return;
  urlInput.value = next.destination?.url ?? '';
  nameInput.value = next.destination?.name ?? DEFAULT_DISPLAY_NAME;
  modeInput.value = next.destination?.mode ?? 'weekly';
  fieldInput.value = next.destination?.field ?? '';
  currencyInput.value = next.destination?.currency ?? 'USD';
  byId('subscription-list-field').value = next.destination?.listField ?? '';
  byId('subscription-remaining-field').value = next.destination?.remainingField ?? '';
  byId('subscription-days-field').value = next.destination?.daysField ?? '';
  byId('subscription-plan-field').value = next.destination?.planField ?? '';
  byId('subscription-status-field').value = next.destination?.statusField ?? '';
  byId('subscription-monthly-match').value = next.destination?.monthlyMatch ?? '月卡';
  byId('subscription-active-value').value = next.destination?.activeValue ?? 'active';
  byId('show-in-bar').checked = next.destination?.showInBar !== false;
}

function clearDraft() {
  destinationDirty = false;
  keyInput.value = '';
  conceal();
  closeConfirm();
  fieldError('');
  destinationFieldError('');
  byId('delete-platform-confirm').hidden = true;
}

// Visible state words so a row never relies on colour alone.
const toneWords = { danger: '异常', warning: '注意' };

function part(className, value) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = value;
  return span;
}

function renderList(platforms) {
  const list = byId('platform-list');
  list.replaceChildren();
  byId('platform-empty').hidden = platforms.length > 0;
  for (const row of platforms) {
    const button = document.createElement('button');
    button.type = 'button';
    const short = row.short ?? '';
    // `short` is "name · value"; split it so long names wrap without pushing the amount away.
    const value = row.name && short.startsWith(row.name) ? short.slice(row.name.length).replace(/^\s*·\s*/, '') : '';
    const dot = part('dot', '');
    dot.setAttribute('aria-hidden', 'true');
    button.append(dot, part('name', value ? row.name : short));
    if (value) button.append(part('value', value));
    if (toneWords[row.tone]) button.append(part('flag', toneWords[row.tone]));
    button.className = 'platform';
    button.dataset.tone = row.tone ?? 'neutral';
    button.title = row.tooltip ?? short;
    button.setAttribute('aria-pressed', String(!adding && row.id === profileId));
    button.addEventListener('click', () => {
      if (busy) return;
      // Switch only once the platform's snapshot arrives; on failure the screen, drafts and
      // every action stay with the platform that is still displayed.
      return act(async () => {
        const next = await api.plugin.request('balance.snapshot', target({}, row.id));
        adding = false;
        clearDraft();
        ++readNumber;
        render(next);
        byId('settings').open = needsSetup();
      }, { failure: '读取平台失败，请重试。' });
    });
    list.append(button);
  }
}

function render(next) {
  if (profileId && next.profileId && profileId !== next.profileId) clearDraft();
  profileId = next.profileId;
  renderList(next.platforms ?? []);
  if (adding) next = { platforms: next.platforms, destination: null, seats: [], kind: 'unconfigured', title: '添加平台' };
  state = next;
  renderDestination(next);
  const facts = next.facts ?? {};
  byId('station').textContent = facts.station || next.destination?.name || DEFAULT_DISPLAY_NAME;
  summary.dataset.tone = next.tone ?? 'neutral';
  byId('status').textContent = next.title;
  byId('amount-block').hidden = !facts.amount;
  // The state title already names the 7-day balance; only label the amount when it adds meaning (old ledger).
  const amountLabel = byId('amount-label');
  amountLabel.textContent = facts.amountLabel ?? '';
  amountLabel.hidden = !facts.amountLabel || ['current', 'zero', 'negative'].includes(next.kind);
  byId('amount').textContent = facts.amount ?? '';
  renderDetails();
  const hint = byId('hint');
  hint.textContent = hints[next.kind] ?? '';
  hint.hidden = !hint.textContent;

  const keyState = byId('key-state');
  keyState.textContent = !next.destination ? '请先保存接口设置。'
    : next.kind === 'unconfigured' ? '尚未保存当前接口地址的 Key。'
      : keyVerified.has(next.kind) ? '已保存当前接口地址的 Key，出于安全考虑不显示内容。输入新 Key 可替换。' : '';
  keyState.hidden = !keyState.textContent;
  if (!next.destination || next.kind === 'unconfigured') closeConfirm();

  const draft = picker.value;
  const hasDraft = draft && draft !== shownSeat && next.seats.some(seat => seat.id === draft);
  shownSeat = next.seatId;
  picker.replaceChildren(new Option('请选择席位', ''));
  for (const { id, label } of next.seats) picker.add(new Option(label, id));
  picker.value = hasDraft ? draft : shownSeat ?? '';
  byId('seat-section').hidden = next.seats.length === 0 || (next.seats.length === 1 && !!shownSeat);
  // Settings stay folded in daily use and open by themselves whenever setup is unfinished.
  if (needsSetup()) byId('settings').open = true;
  controls();
}

function needsSetup() {
  return adding || !state?.destination || state.kind === 'unconfigured';
}

async function read() {
  const number = ++readNumber;
  const next = await api.plugin.request('balance.snapshot', target());
  if (number === readNumber) render(next);
}

function say(text, tone) {
  notice.textContent = text;
  if (tone) notice.dataset.tone = tone; else delete notice.dataset.tone;
}

function setFieldError(element, input, text) {
  element.textContent = text;
  element.hidden = !text;
  if (text) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
}

function fieldError(text) {
  setFieldError(keyError, keyInput, text);
}

function destinationFieldError(text) {
  setFieldError(destinationError, urlInput, text);
}

function focusFirst(...elements) {
  for (const element of elements) {
    if (element && !element.disabled && !element.hidden) { element.focus?.(); return; }
  }
}

async function act(work, { failure, success = '', field = null, focus = [] }) {
  if (busy) return;
  busy = true;
  controls();
  say('处理中…');
  try {
    await work();
    await read();
    say(success);
  } catch (error) {
    const message = error instanceof Shown ? error.message : failure;
    if (field === 'key') { fieldError(message); say(''); }
    else if (field === 'destination') { destinationFieldError(message); say(''); }
    else say(message, 'danger');
  } finally {
    busy = false;
    controls();
    // Keep keyboard focus when the control that started the action is now disabled or hidden.
    const active = document.activeElement;
    if (!active || active === document.body || active.disabled || active.hidden) focusFirst(...focus, summary);
  }
}

function conceal() {
  keyInput.type = 'password';
  reveal.textContent = '显示';
  reveal.setAttribute('aria-pressed', 'false');
}

function openConfirm() {
  confirming = true;
  confirmBox.hidden = false;
  controls();
  byId('remove-yes').focus?.();
}

function closeConfirm() {
  if (!confirming) return false;
  confirming = false;
  confirmBox.hidden = true;
  controls();
  return true;
}

function saveDestination() {
  destinationFieldError('');
  return act(async () => {
    const destination = normalizeDestination({ url: urlInput.value, name: nameInput.value });
    if (modeInput.value === 'account') {
      const field = fieldInput.value.trim();
      const currency = currencyInput.value.trim().toUpperCase();
      if (!pathPattern.test(field)) throw new Shown('请填写以点分隔的余额字段，例如 data.balance。');
      if (!/^[A-Z]{3}$/.test(currency)) throw new Shown('请填写三位币种代码，例如 USD。');
      Object.assign(destination, { mode: 'account', field, currency });
    }
    if (modeInput.value === 'subscription') {
      const listField = byId('subscription-list-field').value.trim();
      const remainingField = byId('subscription-remaining-field').value.trim();
      const planField = byId('subscription-plan-field').value.trim();
      const statusField = byId('subscription-status-field').value.trim();
      const daysField = byId('subscription-days-field').value.trim();
      const monthlyMatch = byId('subscription-monthly-match').value.trim();
      const activeValue = byId('subscription-active-value').value.trim();
      const currency = currencyInput.value.trim().toUpperCase();
      if (![listField, remainingField, planField, statusField].every(value => pathPattern.test(value))) {
        throw new Shown('请填写有效的套餐字段路径。');
      }
      if (daysField && !pathPattern.test(daysField)) throw new Shown('请填写有效的套餐天数字段路径。');
      if (!monthlyMatch) throw new Shown('请填写月卡名称关键词。');
      if (!activeValue) throw new Shown('请填写有效状态值。');
      if (!/^[A-Z]{3}$/.test(currency)) throw new Shown('请填写三位币种代码，例如 USD。');
      Object.assign(destination, {
        mode: 'subscription', listField, remainingField, planField, statusField, daysField, monthlyMatch, activeValue, currency
      });
    }
    if (!byId('show-in-bar').checked) destination.showInBar = false;
    const saved = adding ? await api.plugin.request('balance.add', destination)
      : await api.plugin.request('balance.configure', target(destination));
    adding = false;
    profileId = saved.profileId;
    ++readNumber;
    destinationDirty = false;
  }, {
    failure: '接口设置保存或刷新失败，请检查插件权限后重试。',
    success: '接口设置已保存。请为该接口地址保存 Key。',
    field: 'destination',
    focus: [keyInput, urlInput]
  });
}

function currentDestination() {
  if (!hasSavedDestination()) throw new Shown('请先保存接口设置。');
  return { destination: state.destination, owner: state.profileId };
}

function changeCredential(remove) {
  fieldError('');
  return act(async () => {
    const { destination, owner } = currentDestination();
    const secretKey = await keyForDestination(destination, owner);
    if (remove) {
      keyInput.value = '';
      await api.host.call('secrets.delete', { key: secretKey });
    } else {
      const value = keyInput.value.trim();
      keyInput.value = '';
      conceal();
      if (!value) throw new Shown('请先输入 Key。');
      if (/\s/.test(value)) throw new Shown('Key 中不能有空格或换行，请重新复制后粘贴。未保存。');
      const protection = await api.host.call('secrets.protection', {});
      if (protection.status !== 'os-keyring') {
        throw new Shown('Orca 加密存储不可用（需要系统密钥保护），未保存 Key。请检查 Windows 登录会话后重试。');
      }
      await api.host.call('secrets.set', { key: secretKey, value });
    }
    await api.plugin.request('balance.credentialsChanged', target({}, owner));
  }, {
    failure: '密钥操作或刷新失败，请检查 Orca 加密存储和插件权限，然后重试。',
    success: remove ? '当前接口地址的密钥已删除。' : 'Key 已保存到 Orca 加密存储，查询结果见上方。',
    field: 'key',
    focus: remove ? [byId('remove'), keyInput] : [keyInput]
  });
}

byId('destination').addEventListener('submit', event => {
  event.preventDefault();
  if (api && !byId('save-destination').disabled) return saveDestination();
});
byId('credentials').addEventListener('submit', event => {
  event.preventDefault();
  if (api && !byId('save').disabled) return changeCredential(false);
});
if (api) {
  byId('add-platform').addEventListener('click', () => {
    if (busy || adding || !state) return;
    clearDraft();
    adding = !!state.destination;
    render(state);
    byId('destination-url').focus();
  });
  byId('delete-platform').addEventListener('click', () => {
    byId('delete-platform-confirm').hidden = false;
    byId('delete-platform-no').focus?.();
  });
  byId('delete-platform-no').addEventListener('click', () => {
    byId('delete-platform-confirm').hidden = true;
    focusFirst(byId('delete-platform'));
  });
  byId('delete-platform-yes').addEventListener('click', () => act(async () => {
    const next = await api.plugin.request('balance.remove', target({}, state.profileId));
    ++readNumber;
    clearDraft();
    profileId = next.profileId;
  }, { failure: '移除平台失败，请刷新后重试。' }));
  byId('refresh-all').addEventListener('click', () => act(() => api.plugin.request('balance.refreshAll', {}), { failure: '刷新失败，请重试。' }));
  reveal.addEventListener('click', () => {
    const show = keyInput.type === 'password';
    keyInput.type = show ? 'text' : 'password';
    reveal.textContent = show ? '隐藏' : '显示';
    reveal.setAttribute('aria-pressed', String(show));
  });
  byId('remove').addEventListener('click', openConfirm);
  byId('remove-no').addEventListener('click', () => { closeConfirm(); focusFirst(byId('remove')); });
  confirmBox.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (closeConfirm()) focusFirst(byId('remove'));
  });
  byId('remove-yes').addEventListener('click', () => {
    if (!closeConfirm()) return;
    return changeCredential(true);
  });
  byId('refresh').addEventListener('click', () =>
    act(() => api.plugin.request('balance.refresh', target()), { failure: '刷新失败，请重试。', focus: [byId('refresh')] }));
  byId('choose').addEventListener('click', () =>
    act(() => api.plugin.request('balance.selectSeat', target({ id: picker.value })), {
      failure: '席位保存失败，请刷新后重新选择。', success: '已切换到所选席位。', focus: [picker, byId('refresh')]
    }));
  picker.addEventListener('change', controls);
  function editDestination() {
    destinationDirty = true;
    if (!destinationError.hidden) destinationFieldError('');
    controls();
  }
  for (const input of [urlInput, nameInput, fieldInput, currencyInput,
    byId('subscription-list-field'), byId('subscription-remaining-field'), byId('subscription-plan-field'),
    byId('subscription-status-field'), byId('subscription-monthly-match'), byId('subscription-active-value'), byId('subscription-days-field')]) {
    input.addEventListener('input', editDestination);
  }
  modeInput.addEventListener('change', editDestination);
  byId('show-in-bar').addEventListener('change', editDestination);
  urlInput.addEventListener('change', () => { keyInput.value = ''; conceal(); controls(); });
  keyInput.addEventListener('input', () => { if (!keyError.hidden) fieldError(''); controls(); });
  api.plugin.on('balance.changed', () => { void read().catch(() => say('读取余额失败，请刷新。', 'danger')); });
  if (typeof setInterval === 'function') setInterval(() => { if (state) renderDetails(); }, 30_000);
  controls();
  void read().catch(() => say('读取余额失败，请刷新。', 'danger'));
} else {
  byId('status').textContent = '请在 Orca 桌面端打开此面板。';
  summary.setAttribute('aria-busy', 'false');
}
