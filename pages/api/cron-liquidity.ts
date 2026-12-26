import 'source-map-support'
import { getCacheFromRedis, redisSetWithTimestamp } from '@app/util/redis';
import { timestampToUTC } from '@app/util/misc';
import { liquidityCacheKey } from './transparency/liquidity';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false });
  else if (req.headers.authorization !== `Bearer ${process.env.API_SECRET_KEY}`) return res.status(401).json({ success: false });

  try {
    const response = await fetch('https://www.inverse.finance/api/transparency/liquidity');
    if (!response.ok) throw new Error('Liquidity fetch failed');
    const liquidityData = await response.json();
    const now = Date.now();
    if (!liquidityData?.aeroBlock || !liquidityData.liquidity?.length ||
        !(Math.abs(now - liquidityData.timestamp) < 15 * 60_000)) {
      throw new Error('Missing or stale liquidity data');
    }
    const history = await getCacheFromRedis('liquidity-history', false, 0, true);
    if (!Array.isArray(history?.entries)) throw new Error('Cannot read liquidity history');
    const utcDate = timestampToUTC(now);

    await redisSetWithTimestamp(`liquidity-snapshot-${utcDate}`, {
      liquidityApiVersion: liquidityCacheKey,
      ...liquidityData,
    });

    history.entries = history.entries.concat(liquidityData);

    await redisSetWithTimestamp(`liquidity-history`, {
      timestamp: now,
      entries: history.entries,
    }, true);

    res.status(200).json({
      utcDate,
      success: true,
      dataTimestamp: liquidityData?.timestamp,
      nbPools: liquidityData?.liquidity?.length,
      liquidityApiVersion: liquidityCacheKey,
      historyEntries: history.entries.length,
    });
  } catch (err) {
    console.error(err);
    res.status(503).json({ success: false })
  }
}