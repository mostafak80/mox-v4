const currencies = ['EGP', 'SAR', 'IQD', 'MVR', 'JPY', 'USD'];
export const PUBLIC_RATES_URL = 'https://open.er-api.com/v6/latest/USD';

export function validateMarketRates(snapshot) {
  const rates = Object.fromEntries(currencies.map(code => [code, snapshot?.rates?.[code]]));
  if (rates.USD !== 1 || !Object.values(rates).every(rate => Number.isFinite(rate) && rate > 0)) {
    throw new Error('Invalid exchange rates');
  }
  const { asOf, next } = snapshot;
  if (!Number.isFinite(asOf) || asOf <= 0 || asOf > Date.now() + 300_000 ||
      !Number.isFinite(next) || next <= asOf) {
    throw new Error('Invalid exchange rate dates');
  }
  return { rates, asOf, next };
}

export function parseProviderRates(data) {
  if (data?.result !== 'success' || data.base_code !== 'USD') throw new Error('Exchange rate provider unavailable');
  return validateMarketRates({
    rates: data.conversion_rates || data.rates,
    asOf: data.time_last_update_unix * 1000,
    next: data.time_next_update_unix * 1000
  });
}

export async function requestRates(url, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error('Exchange rates unavailable');
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}
