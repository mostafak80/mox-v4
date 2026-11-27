import { parseProviderRates, PUBLIC_RATES_URL, requestRates } from '../mox1/market-rates.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (new URL(req.url, 'http://localhost').search) {
    return res.status(400).json({ error: 'Query parameters not supported' });
  }

  const key = process.env.EXCHANGE_RATE_API_KEY?.trim();
  const accountUrl = key ? `https://v6.exchangerate-api.com/v6/${encodeURIComponent(key)}/latest/USD` : null;
  for (const url of [accountUrl, PUBLIC_RATES_URL]) {
    if (!url) continue;
    try {
      const { rates, asOf, next } = parseProviderRates(await requestRates(url, 3200));
      const untilNext = Math.floor((next - Date.now()) / 1000);
      const sharedCache = Math.max(30, Math.min(1800, untilNext));
      res.setHeader('Vercel-CDN-Cache-Control', `public, s-maxage=${sharedCache}`);
      return res.status(200).json({ rates, asOf, next });
    } catch {
      // Fall back to the public provider without leaking the request URL or key.
    }
  }
  return res.status(503).json({ error: 'Exchange rates temporarily unavailable' });
}
