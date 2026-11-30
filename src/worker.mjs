import {
  BalanceError, DEFAULT_DISPLAY_NAME, UnknownBalance, fetchBalance, keyForDestination,
  normalizeDestination, seatView, view
} from './providers/weekly.mjs';

const POLL_MS = 10 * 60_000;
const DESTINATION_KEY = 'balance.destination';
const SEAT_KEY = 'balance.weeklySeat';
const tones = {
  current: 'success', zero: 'warning', negative: 'danger', ledger: 'warning',
  config: 'warning', missing: 'warning', error: 'danger', unknown: 'warning'
};

function rememberedSeat(value, destination) {
  if (value === null || value === undefined || value.destination !== destination.url) return null;
  if (typeof value.id === 'string' && /^\d+$/.test(value.id) && typeof value.confirmed === 'boolean') {
    return { id: value.id, confirmed: value.confirmed };
  }
  // A prior choice was required, or stored data could not identify a seat.
  return { id: null, confirmed: false };
}

let stop;
export default function activate(orca) {
  let closed = false;
  let generation = 0;
  let balance = null;
  let selected = null;
  let destination = null;
  let current = view('loading', '查询中', '正在读取余额。');
  let controller;
  let pendingRefresh;
  let queue = Promise.resolve();
  const subscriptions = [];

  const destinationFacts = () => ({ station: destination?.name || DEFAULT_DISPLAY_NAME, mode: destination?.mode ?? 'weekly' });

  function snapshot() {
    return {
      ...current,
      tone: tones[current.kind] ?? 'neutral',
      seats: (balance?.seats ?? []).map(({ id, label }) => ({ id, label })),
      seatId: ['choose', 'missing', 'empty'].includes(current.kind) ? null : selected?.id ?? null,
      destination: destination ? { ...destination } : null
    };
  }

  async function publish(next, epoch) {
    if (closed || epoch !== generation) return;
    current = next;
    try {
      await orca.host.call('statusBar.update', {
        id: 'weekly', text: next.short, tooltip: next.tooltip, tone: tones[next.kind] ?? 'neutral'
      });
    } catch {
      if (closed || epoch !== generation) return;
      const failed = '更新失败，请手动刷新。';
      current = { ...next, rows: [...next.rows, ['状态栏', failed]], facts: { ...next.facts, statusBar: failed } };
    }
    if (!closed && epoch === generation) await orca.panels.post('balance.changed', {});
  }

  function enqueue(work) {
    const result = queue.then(async () => { if (!closed) await work(); });
    queue = result.catch(() => {});
    return result;
  }

  async function loadDestination() {
    const stored = await orca.storage.get(DESTINATION_KEY);
    if (stored === null || stored === undefined) return null;
    return normalizeDestination(stored);
  }

  function refresh() {
    if (pendingRefresh) return pendingRefresh;
    const epoch = generation;
    const job = enqueue(async () => {
      if (epoch !== generation) return;
      controller = new AbortController();
      try {
        destination = await loadDestination();
        if (epoch !== generation || closed) return;
        if (!destination) {
          balance = selected = null;
          await publish(view('unconfigured', '未配置', '请先保存余额接口地址。'), epoch);
          return;
        }
        const { status } = await orca.host.call('secrets.protection', {});
        if (status !== 'os-keyring') throw new BalanceError('Orca 系统密钥保护不可用，请检查 Windows 登录会话。');
        const secretKey = await keyForDestination(destination);
        const { value: key } = await orca.host.call('secrets.get', { key: secretKey });
        if (epoch !== generation || closed) return;
        if (!key) {
          balance = selected = null;
          await publish(view('unconfigured', '未配置', '请在中转余额面板保存接口凭证。', [], destinationFacts()), epoch);
          return;
        }
        const next = await fetchBalance(destination, key, controller.signal);
        if (epoch !== generation || closed) return;
        if (destination.mode === 'account') {
          balance = selected = null;
          const facts = { ...destinationFacts(), amount: next.display, amountLabel: '账户余额' };
          await publish(view(next.kind, next.display, '账户余额', [['账户余额', next.display]], facts), epoch);
          return;
        }
        let choice = rememberedSeat(await orca.storage.get(SEAT_KEY), destination);
        if (epoch !== generation || closed) return;
        if (!choice && next.seats.length) {
          choice = { id: next.seats.length === 1 ? next.seats[0].id : null, confirmed: false };
          // Bind the first sole seat to this exact destination before displaying it.
          await orca.storage.set(SEAT_KEY, { destination: destination.url, ...choice });
        }
        if (epoch !== generation || closed) return;
        balance = next;
        selected = choice;
        await publish(seatView(next, choice, destination.name), epoch);
      } catch (error) {
        if (epoch !== generation || closed) return;
        balance = selected = null;
        const unknown = error instanceof UnknownBalance;
        const message = error instanceof BalanceError ? error.message : '无法读取 Orca 插件数据，请检查插件权限后刷新。';
        await publish(view(unknown ? 'unknown' : 'error', unknown ? '未知' : '查询失败', message, [], destinationFacts()), epoch);
      } finally {
        controller = undefined;
      }
    });
    pendingRefresh = job;
    const release = () => { if (pendingRefresh === job) pendingRefresh = undefined; };
    job.then(release, release);
    return job;
  }

  function restart(message) {
    const epoch = ++generation;
    controller?.abort();
    balance = selected = null;
    current = view('loading', '查询中', message, [], destinationFacts());
    pendingRefresh = undefined;
    void enqueue(() => publish(current, epoch)).catch(() => {});
    return refresh();
  }

  function credentialsChanged() {
    return restart('正在重新读取密钥。');
  }

  async function configure(input) {
    let next;
    try { next = normalizeDestination(input); }
    catch (error) { throw new Error(error.message); }
    await orca.storage.set(DESTINATION_KEY, next);
    destination = next;
    return restart('正在读取新接口。');
  }

  function selectSeat({ id } = {}) {
    const epoch = generation;
    return enqueue(async () => {
      if (epoch !== generation || !destination || !balance?.seats.some(seat => seat.id === id)) {
        throw new Error('席位列表已变化，请重新选择。');
      }
      const choice = { id, confirmed: true };
      try {
        await orca.storage.set(SEAT_KEY, { destination: destination.url, ...choice });
      } catch {
        throw new Error('无法保存席位选择，请检查 Orca 插件存储权限。');
      }
      if (epoch !== generation || closed) return;
      selected = choice;
      await publish(seatView(balance, selected, destination.name), epoch);
    });
  }

  const handle = (name, handler) => subscriptions.push(orca.panels.handle(name, handler));
  handle('balance.snapshot', snapshot);
  handle('balance.refresh', async () => { await refresh(); return snapshot(); });
  handle('balance.credentialsChanged', async () => { await credentialsChanged(); return snapshot(); });
  handle('balance.configure', async input => { await configure(input); return snapshot(); });
  handle('balance.selectSeat', async input => { await selectSeat(input); return snapshot(); });
  subscriptions.push(orca.commands.register('refresh', async () => { await refresh(); return current.short; }));

  const backgroundRefresh = () => { void refresh().catch(() => {}); };
  const timer = setInterval(backgroundRefresh, POLL_MS);
  backgroundRefresh();
  stop = async () => {
    closed = true;
    clearInterval(timer);
    controller?.abort();
    for (const sub of subscriptions) sub.dispose();
    await queue;
  };
}

export async function deactivate() {
  const shutdown = stop;
  stop = undefined;
  await shutdown?.();
}