import { BaseProvider } from '@ethersproject/providers';
import { BigNumber, Contract } from 'ethers';
import { BURN_ADDRESS } from '@app/config/constants';
import { NetworkIds, Token } from '@app/types';
import { CHAIN_TOKENS } from '@app/variables/tokens';
import { getBnToNumber } from './markets';
import { getGroupedMulticallOutputs, getMulticallOutput } from './multicall';

// Aero (unified Aerodrome & Velodrome protocol): nft of the concentrated liquidity positions on mainnet
const AERO_CL_POSITIONS_NFT = '0x4857DB576eE0e45F10525eC59527BfD10beeC60b';

// token amounts of a concentrated liquidity position (uniswap v3 math)
const getClPositionAmounts = (liquidity: BigNumber, tickLower: number, tickUpper: number, sqrtPriceX96: BigNumber) => {
  const L = getBnToNumber(liquidity, 0);
  const [sqrtA, sqrtB] = [tickLower, tickUpper].map(tick => Math.sqrt(1.0001 ** tick));
  // current price bounded to the position range
  const sqrtP = Math.min(Math.max(getBnToNumber(sqrtPriceX96, 0) / 2 ** 96, sqrtA), sqrtB);
  return [L * (sqrtB - sqrtP) / (sqrtP * sqrtB), L * (sqrtP - sqrtA)];
}

// the account positions in a mainnet Aero concentrated liquidity pool, staked in the gauge of the pool or not
// the pairs of the pool have to be in the [token0, token1] order, the amounts are in the same order
export const getAeroClPositions = async (account: string, pool: Pick<Token, 'address' | 'pairs'>, provider: BaseProvider): Promise<{ id: string, amounts: number[] }[]> => {
  const nft = new Contract(AERO_CL_POSITIONS_NFT, [
    'function balanceOf(address) view returns (uint256)',
    'function tokenOfOwnerByIndex(address, uint256) view returns (uint256)',
    'function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  ], provider);
  const poolContract = new Contract(pool.address, [
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, bool)',
    'function tickSpacing() view returns (int24)',
    'function gauge() view returns (address)',
  ], provider);
  const [nbUnstaked, slot0, tickSpacing, gauge] = await getMulticallOutput([
    { contract: nft, functionName: 'balanceOf', params: [account] },
    { contract: poolContract, functionName: 'slot0' },
    { contract: poolContract, functionName: 'tickSpacing' },
    { contract: poolContract, functionName: 'gauge' },
  ], 1, undefined, provider);
  const [stakedIds, unstakedIds] = await getGroupedMulticallOutputs([
    // not all the pools have a gauge
    gauge === BURN_ADDRESS ? [] : [{ contract: new Contract(gauge, ['function stakedValues(address) view returns (uint256[])'], provider), functionName: 'stakedValues', params: [account] }],
    [...Array(nbUnstaked.toNumber()).keys()].map(i => ({ contract: nft, functionName: 'tokenOfOwnerByIndex', params: [account, i] })),
  ], 1, undefined, provider);
  const ids: BigNumber[] = [...stakedIds.flat(), ...unstakedIds];
  if (!ids.length) {
    return [];
  }
  const positions: any[] = await getMulticallOutput(ids.map(id => ({ contract: nft, functionName: 'positions', params: [id] })), 1, undefined, provider);
  const [token0, token1] = pool.pairs!.map(address => CHAIN_TOKENS[NetworkIds.mainnet][address]);
  return positions
    .map((p, i) => ({ ...p, id: ids[i].toString() }))
    // the unstaked nfts can be positions of other pools
    .filter(p => p.token0.toLowerCase() === token0.address.toLowerCase() && p.token1.toLowerCase() === token1.address.toLowerCase() && p.tickSpacing === tickSpacing && p.liquidity.gt(0))
    .map(p => {
      const [amount0, amount1] = getClPositionAmounts(p.liquidity, p.tickLower, p.tickUpper, slot0.sqrtPriceX96);
      return { id: p.id, amounts: [amount0 / 10 ** token0.decimals, amount1 / 10 ** token1.decimals] };
    });
}
