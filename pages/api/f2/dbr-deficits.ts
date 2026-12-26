import { dbrPools, sumDbrReserves } from '@app/util/aero-liquidity';
import { BigNumber, Contract } from 'ethers'
import 'source-map-support'
import { DBR_ABI } from '@app/config/abis'
import { getNetworkConfigConstants } from '@app/util/networks'
import { getProvider } from '@app/util/providers';
import { getCacheFromRedis, redisSetWithTimestamp } from '@app/util/redis'
import { getBnToNumber } from '@app/util/markets'
import { CHAIN_ID } from '@app/config/constants';
import { F2_UNIQUE_USERS_CACHE_KEY } from './firm-positions';
import { getGroupedMulticallOutputs } from '@app/util/multicall';
import { dbrCircSupplyCacheKey } from '../dbr/circulating-supply';

const { F2_MARKETS, DBR } = getNetworkConfigConstants();

export const DBR_SPENDERS_CACHE_KEY = `f2dbr-v1.0.8`;

export default async function handler(req, res) {
  const { cacheFirst } = req.query;
  try {
    const cacheDuration = 300;
    res.setHeader('Cache-Control', `public, max-age=${cacheDuration}`);
    const validCache = await getCacheFromRedis(DBR_SPENDERS_CACHE_KEY, cacheFirst !== 'true', cacheDuration);
    if (validCache) {
      res.status(200).json(validCache);
      return
    }

    const provider = getProvider(CHAIN_ID);

    const uniqueUsersCacheData = (await getCacheFromRedis(F2_UNIQUE_USERS_CACHE_KEY, false)) || null;
    if (!uniqueUsersCacheData) {
      return res.json({});
    }

    const dbrContract = new Contract(DBR, DBR_ABI, provider);

    const marketUsersAndEscrows = uniqueUsersCacheData?.marketUsersAndEscrows || {};
    let dbrUsers: string[] = [];

    F2_MARKETS.map(market => {
      const marketUsers = marketUsersAndEscrows[market.address]?.users || [];
      dbrUsers = dbrUsers.concat(marketUsers);
    });

    dbrUsers = [...new Set(dbrUsers)];

    const [signedBalanceBn, debtsBn, reserves] = await getGroupedMulticallOutputs(
      [
        dbrUsers.map(u => {
          return { contract: dbrContract, functionName: 'signedBalanceOf', params: [u] }
        }),
        dbrUsers.map(u => {
          return { contract: dbrContract, functionName: 'debts', params: [u] }
        }),
        dbrPools.map(holder => ({ contract: dbrContract, functionName: 'balanceOf', params: [holder] })),
      ], 1, await provider.getBlockNumber(), provider, true
    );

    if (![signedBalanceBn, debtsBn].every(group => group.length === dbrUsers.length && group.every(BigNumber.isBigNumber))) {
      throw new Error('Incomplete DBR user balances');
    }

    const circSupply = parseFloat((await getCacheFromRedis(dbrCircSupplyCacheKey, false)) || '0');

    const lpsDbrBalance = getBnToNumber(sumDbrReserves(reserves));

    const activeDbrHolders = signedBalanceBn.map((bn, i) => {
      const signedBalance = getBnToNumber(bn);
      const debt = getBnToNumber(debtsBn[i]);
      const balance = Math.max(signedBalance, 0);
      return {
        signedBalance: signedBalance,
        deficit: Math.min(0, signedBalance),
        balance,
        debt,
        user: dbrUsers[i],
      }
    });

    const totalDebt = activeDbrHolders.reduce((acc, i) => acc + i.debt, 0);
    // all users not just firm
    const totalUsersBalance = circSupply - lpsDbrBalance;

    const resultData = {
      timestamp: Date.now(),
      totalDebt,
      dbrHeldByAllUsers: totalUsersBalance,
      inventory: totalDebt > 0 ? totalUsersBalance / totalDebt * 365 : 0,
      activeDbrHolders,
    }

    await redisSetWithTimestamp(DBR_SPENDERS_CACHE_KEY, resultData);

    res.status(200).json(resultData)
  } catch (err) {
    console.error(err);
    // if an error occured, try to return last cached results
    try {
      const cache = await getCacheFromRedis(DBR_SPENDERS_CACHE_KEY, false);
      if (cache) {
        console.log('Api call failed, returning last cache found');
        res.status(200).json(cache);
      } else {
        res.status(500).json({ success: false });
      }
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false });
    }
  }
}
