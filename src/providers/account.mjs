const pathPattern = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/;

function path(value, label) {
  const result = String(value ?? '').trim();
  if (result.length > 256 || !pathPattern.test(result)) throw new Error(`请填写有效的${label}路径。`);
  return result;
}

export function accountSettings(value) {
  const currency = String(value.currency ?? 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('请填写三位币种代码，例如 USD。');
  if (value.mode !== 'subscription') return { mode: 'account', field: path(value.field, '余额字段'), currency };
  const activeValue = String(value.activeValue ?? 'active').trim();
  const monthlyMatch = String(value.monthlyMatch ?? '月卡').trim();
  if (!activeValue || !monthlyMatch) throw new Error('请填写有效状态值和月卡名称关键词。');
  return {
    mode: 'subscription', currency, activeValue, monthlyMatch,
    listField: path(value.listField, '套餐列表'), remainingField: path(value.remainingField, '剩余额度'),
    planField: path(value.planField, '套餐名称'), statusField: path(value.statusField, '状态'),
    daysField: value.daysField ? path(value.daysField, '套餐天数') : ''
  };
}

function read(payload, field) {
  let value = payload;
  for (const part of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return null;
    value = value[part];
  }
  return value;
}

function formatAmount(value, currency) {
  if (typeof value === 'string') {
    value = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  } else if (typeof value !== 'number') {
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const format = new Intl.NumberFormat('en-US', {
    style: 'currency', currency, minimumFractionDigits: 1, maximumFractionDigits: 1
  });
  return { display: format.format(value), kind: number < 0 ? 'negative' : number === 0 ? 'zero' : 'current' };
}

export function accountAmount(payload, { field, currency }) {
  return formatAmount(read(payload, field), currency);
}

export function subscriptionAmount(payload, settings) {
  const subscriptions = read(payload, settings.listField);
  if (!Array.isArray(subscriptions)) return null;
  const keyword = settings.monthlyMatch.toLowerCase();
  const subscription = subscriptions.find(item => {
    if (read(item, settings.statusField) !== settings.activeValue) return false;
    const name = read(item, settings.planField);
    if (typeof name === 'string' && name.toLowerCase().includes(keyword)) return true;
    if (!settings.daysField) return false;
    const days = read(item, settings.daysField);
    return (typeof days === 'number' || typeof days === 'string') && /^(28|29|30|31)$/.test(String(days));
  });
  if (!subscription) return null;
  const amount = formatAmount(read(subscription, settings.remainingField), settings.currency);
  const planName = read(subscription, settings.planField);
  return amount && { ...amount, planName: typeof planName === 'string' ? planName : '' };
}
