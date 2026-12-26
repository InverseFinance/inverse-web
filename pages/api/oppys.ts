import 'source-map-support'
import { liquidityCacheKey } from './transparency/liquidity'
import { getCacheFromRedis, redisSetWithTimestamp } from '@app/util/redis'
import { getYieldOppys } from '@app/util/markets'

export default async function handler(req, res) {
  const cacheKey = `oppys-v1.0.5`;
  const { cacheFirst } = req.query;

  try {
    const cacheDuration = 60;
    res.setHeader('Cache-Control', `public, max-age=${cacheDuration}`);
    const validCache = await getCacheFromRedis(cacheKey, cacheFirst !== 'true', cacheDuration);
    if (validCache) {
      res.status(200).json(validCache);
      return
    }

    const [pools, snapshot] = await Promise.all([
      getYieldOppys(),
      getCacheFromRedis(liquidityCacheKey, true, 300),
    ]);
    // DefiLlama can lag large withdrawals. Prefer fresh on-chain TVL for the migrated pools.
    if (snapshot?.aeroBlock) {
      const liquidity: { chainId: string, protocol: string, defillamaPoolId?: string, tvl: number }[] = snapshot.liquidity;
      const rows = liquidity.filter(lp => lp.chainId === '1' && lp.protocol === 'AERO' && lp.defillamaPoolId);
      for (const pool of pools) {
        const row = rows.find(lp => lp.defillamaPoolId === pool.pool);
        if (row) pool.tvlUsd = row.tvl;
      }
    }

    const resultData = {
      pools: pools,
    }

    await redisSetWithTimestamp(cacheKey, resultData);

    res.status(200).json(resultData)
  } catch (err) {
    console.error(err);
    // if an error occured, try to return last cached results
    try {
      const cache = await getCacheFromRedis(cacheKey, false);
      if (cache) {
        console.log('Api call failed, returning last cache found');
        res.status(200).json(cache);
      }
    } catch (e) {
      console.error(e);
    }
  }
}