export function accountSettings(value) {
  const field = String(value.field ?? '').trim();
  if (field.length > 256 || !/^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/.test(field)) {
    throw new Error('请填写以点分隔的余额字段，例如 data.balance。');
  }
  const currency = String(value.currency ?? 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('请填写三位币种代码，例如 USD。');
  return { mode: 'account', field, currency };
}

export function accountAmount(payload, { field, currency }) {
  let value = payload;
  for (const part of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return null;
    value = value[part];
  }
  if (typeof value === 'string') {
    value = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  } else if (typeof value !== 'number') {
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const format = new Intl.NumberFormat('en-US', {
    style: 'currency', currency, maximumFractionDigits: 8
  });
  return {
    display: format.format(value),
    kind: number < 0 ? 'negative' : number === 0 ? 'zero' : 'current'
  };
}
