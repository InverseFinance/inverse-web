import { BigNumber, Contract } from 'ethers';
import { NextApiRequest, NextApiResponse } from 'next';
import { AERO_DBR_POOL, AERO_QUOTER } from '@app/config/constants';
import { getDbrBorrowQuote } from '@app/util/dbr-quote';
import { getNetworkConfigConstants } from '@app/util/networks';
import { getProvider } from '@app/util/providers';

const { DOLA, DBR, INV } = getNetworkConfigConstants('1');
const abi = [
  'function quoteExactInputSingleV3(address,address,uint256,uint160) returns (uint256,uint160,uint32)',
  'function quoteExactOutputSingleV3(address,address,uint256,uint160) returns (uint256,uint160,uint32)',
];

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  const { amount, side = 'buy', durationSecs, slippageBps = '0' } = req.query;
  if (typeof amount !== 'string' || !/^[1-9]\d{0,35}$/.test(amount) ||
    (side !== 'buy' && side !== 'sell' && side !== 'inv' && side !== 'exactOut') ||
    (durationSecs !== undefined && (side !== 'buy' || typeof durationSecs !== 'string' || !/^[1-9]\d{0,8}$/.test(durationSecs))) ||
    typeof slippageBps !== 'string' || !/^\d{1,4}$/.test(slippageBps)) {
    return res.status(400).json({ error: 'Invalid DBR quote parameters' });
  }

  try {
    const provider = getProvider('1');
    const block = await provider.getBlock('latest');
    const quoter = new Contract(AERO_QUOTER, abi, provider);
    const tokenIn = side === 'sell' ? DBR : DOLA;
    const quote = async (size: BigNumber, exactOutput: boolean, pool = AERO_DBR_POOL, input = tokenIn) => {
      const method = exactOutput ? 'quoteExactOutputSingleV3' : 'quoteExactInputSingleV3';
      const [value, sqrtPriceAfter] = await quoter.callStatic[method](pool, input, size, 0, { blockTag: block.number });
      // Slipstream can reach the price limit before filling the order
      if (value.isZero() || sqrtPriceAfter.lte('4295128740') || sqrtPriceAfter.gte('1461446703485210103287273052203988822378723970341')) {
        throw new Error('Incomplete swap');
      }
      return value as BigNumber;
    }

    let size = BigNumber.from(amount);
    if (side === 'inv') {
      // INV -> DOLA -> DBR, only when both CL50 pools can fill
      const dbrPool = new Contract(AERO_DBR_POOL, ['function factory() view returns(address)'], provider);
      const factory = new Contract(await dbrPool.factory({ blockTag: block.number }), [
        'function getPool(address,address,int24) view returns(address)',
      ], provider);
      const invPool = await factory.getPool(INV, DOLA, 50, { blockTag: block.number });
      if (invPool === '0x0000000000000000000000000000000000000000') {
        return res.status(200).json({ amount: null });
      }
      size = await quote(size, false, invPool, INV);
    }
    const result = durationSecs
      ? await getDbrBorrowQuote(size, Number(durationSecs), Number(slippageBps), quote)
      : { amount: (await quote(size, side === 'exactOut')).toString() };
    return res.status(200).json({ ...result, block: block.number, timestamp: block.timestamp * 1000, pool: AERO_DBR_POOL });
  } catch (e) {
    return res.status(503).json({ error: 'Could not quote this amount on Aero' });
  }
}
