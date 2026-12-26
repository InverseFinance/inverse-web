import { BigNumber, utils } from 'ethers';
import type { providers } from 'ethers';
import aero from '../config/aero.js';

const DOLA = '0x865377367054516e17014CcdED1e7d814EDC9ce4';
const DBR = '0xAD038Eb671c44b853887A7E32528FaB35dC5D710';
const INV = '0x41D5D79431A913C4aE7d69a668ecdfE5fF9DFB68';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const TWG = '0x9D5Df30F475CEA915b1ed4C0CCa59255C897b61B';
const TREASURY = '0x926dF14a23BE491164dCF93f4c468A50ef659D5B';

// Reserve holders, not deposit wrappers or separate LP token contracts.
export const dbrPools = [
    '0xC7DE47b9Ca2Fc753D6a2F167D8b3e19c6D18b19a', aero.tri,
    '0x056ef502C1Fc5335172bc95EC4cAE16C2eB9b5b6', // Curve DBR/DOLA
    '0x000000000004444c5dc75cB358380D2e3dE08A90', // Uniswap v4 PoolManager
    aero.dbr, aero.usdc,
];

export function sumDbrReserves(balances: BigNumber[]) {
    if (balances.length !== dbrPools.length || !balances.every(BigNumber.isBigNumber)) {
        throw new Error('Incomplete DBR reserve balances');
    }
    return balances.reduce((sum, balance) => sum.add(balance), BigNumber.from(0));
}

const multicall = new utils.Interface([
    'function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])',
]);
const abi = new utils.Interface([
    'function latestAnswer() view returns (int256)',
    'function balanceOf(address) view returns (uint256)',
    'function totalSupply() view returns (uint256)',
    'function slot0() view returns (uint160,int24,uint16,uint16,uint16,bool)',
    'function liquidity() view returns (uint128)',
    'function observe(uint32[]) view returns (int56[],uint160[])',
    'function gauge() view returns (address)',
    'function stakedValues(address) view returns (uint256[])',
    'function tokenOfOwnerByIndex(address,uint256) view returns (uint256)',
    'function positions(uint256) view returns (uint96,address,address token0,address token1,int24 tickSpacing,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256,uint256,uint128,uint128)',
]);

type Call = [string, string, ...unknown[]];

// All reads are caller independent. Do not turn a failed call into zero ownership.
async function batch(provider: providers.Provider, block: number, calls: Call[]) {
    if (!calls.length) return [];
    const data = multicall.encodeFunctionData('aggregate3', [calls.map(([target, name, ...args]) =>
        [target, false, abi.encodeFunctionData(name, args)])]);
    const result = await provider.call({ to: '0xcA11bde05977b3631167028862bE2a173976CA11', data }, block);
    const [results] = multicall.decodeFunctionResult('aggregate3', result);
    if (results.length !== calls.length) throw new Error('Incomplete liquidity reads');
    return calls.map(([, name], i) => {
        const { success, returnData } = results[i];
        if (!success || returnData === '0x') throw new Error(`Missing ${name} at block ${block}`);
        return abi.decodeFunctionResult(name, returnData);
    });
}

export async function readDbrReserves(provider: providers.Provider, excluded: string[] = []) {
    const supply: Call[] = excluded.length ? [[DBR, 'totalSupply'], ...balances(DBR, excluded)] : [];
    const reads = await batch(provider, await provider.getBlockNumber(), [...balances(DBR, dbrPools), ...supply]);
    const values = reads.map(([value]) => value as BigNumber);
    const [totalSupply, ...excludedBalances] = values.slice(dbrPools.length);
    return { reserves: sumDbrReserves(values.slice(0, dbrPools.length)), totalSupply, excludedBalances };
}

function balances(token: string, holders: string[]): Call[] {
    return holders.map(holder => [token, 'balanceOf', holder]);
}

// Raw token amounts, excluding uncollected fees. Outside the range all principal is on one side.
export function getClPositionAmounts(liquidity: BigNumber, tickLower: number, tickUpper: number, sqrtPriceX96: BigNumber) {
    const L = Number(liquidity);
    const [a, b] = [tickLower, tickUpper].map(tick => Math.sqrt(1.0001 ** tick));
    const p = Math.min(Math.max(Number(sqrtPriceX96) / 2 ** 96, a), b);
    return [L * (b - p) / (p * b), L * (p - a)];
}

const units = (amount: BigNumber, decimals = 18) => Number(utils.formatUnits(amount, decimals));
type Yield = { pool: string, apy?: number, apyMean30d?: number };

export async function readAeroLiquidity(provider: providers.Provider, block: number, yields: Yield[] = []) {
    const [
        [dolaFeed], [invFeed], [ticks], [active], [dbrSqrt], [invSqrt], [dbrGauge], [invGauge], [count],
        [dola0], [dola1], [dolaTri], [dbr1], [dbrUsdc], [dbrTri], [inv0], [invTri], [usdc],
        [triSupply], [triTwg], [triTreasury],
    ] = await batch(provider, block, [
        [aero.dolaFeed, 'latestAnswer'], [aero.invFeed, 'latestAnswer'],
        [aero.dbr, 'observe', [1800, 0]], [aero.dbr, 'liquidity'],
        [aero.dbr, 'slot0'], [aero.inv, 'slot0'], [aero.dbr, 'gauge'], [aero.inv, 'gauge'],
        [aero.nft, 'balanceOf', TWG],
        ...balances(DOLA, [aero.dbr, aero.inv, aero.tri]),
        ...balances(DBR, [aero.dbr, aero.usdc, aero.tri]),
        ...balances(INV, [aero.inv, aero.tri]), [USDC, 'balanceOf', aero.usdc],
        [aero.tri, 'totalSupply'], ...balances(aero.tri, [TWG, TREASURY]),
    ]);
    const dolaUsd = units(dolaFeed);
    const invUsd = units(invFeed);
    const tick = Math.floor(Number(ticks[1].sub(ticks[0])) / 1800);
    const dbrUsd = dolaUsd * 1.0001 ** -tick;
    if (!active.gt(0) || !dbrSqrt.gt(0) || !invSqrt.gt(0) ||
        ![dolaUsd, invUsd, dbrUsd].every(p => Number.isFinite(p) && p > 0)) {
        throw new Error('Invalid Aero price data');
    }

    const gauges = [dbrGauge, invGauge].filter(address => !/^0x0{40}$/i.test(address));
    const nftCalls: Call[] = Array.from({ length: count.toNumber() }, (_, i) => [aero.nft, 'tokenOfOwnerByIndex', TWG, i]);
    const hasUsdcPool = !usdc.isZero() || !dbrUsdc.isZero();
    const lpCalls: Call[] = hasUsdcPool ? [[aero.usdc, 'totalSupply'], ...balances(aero.usdc, [TWG, TREASURY])] : [];
    const holdings = await batch(provider, block, [
        ...lpCalls, ...nftCalls, ...gauges.map((g): Call => [g, 'stakedValues', TWG]),
    ]);
    const unique = new Set(holdings.slice(lpCalls.length).flatMap(([value]) =>
        (Array.isArray(value) ? value : [value]).map(String)));
    const positions = await batch(provider, block, Array.from(unique, id => [aero.nft, 'positions', id]));
    const principal = (token0: string, token1: string, sqrt: BigNumber, price0: number, price1: number) =>
        positions.filter(p => p.tickSpacing === 50 && p.token0 === token0 && p.token1 === token1)
            .reduce((sum, p) => {
                const [a, b] = getClPositionAmounts(p.liquidity, p.tickLower, p.tickUpper, sqrt);
                return sum + (a * price0 + b * price1) / 1e18;
            }, 0);

    function metrics(dola: number, pair: number, depth: number, owned: { twg: number, treasuryContract?: number }, tvl = depth + dola * dolaUsd) {
        const dolaBalance = dola * dolaUsd;
        const ownedAmount = owned.twg + (owned.treasuryContract || 0);
        return {
            tvl, srcTvl: tvl, owned, ownedAmount, perc: tvl ? Math.min(100, ownedAmount / tvl * 100) : 0,
            pairingDepth: depth, dolaBalance, dolaWeight: tvl ? dolaBalance / tvl * 100 : 0,
            mainPartBalance: dola, pairPartBalance: pair,
        };
    }

    function pool(address: string, name: string, pairs: string[], values: ReturnType<typeof metrics>) {
        const defillamaPoolId = aero.yieldIds[address];
        const yieldData = yields.find(y => y.pool === defillamaPoolId);
        const apy = yieldData?.apy;
        return {
            chainId: '1', networkName: 'Ethereum', address, name, symbol: name, lpName: name, pairs, link: aero.poolLink(address),
            image: address === aero.inv ? '/assets/inv-square-dark.jpeg' : '/assets/v2/dbr.webp',
            protocolImage: 'https://assets.coingecko.com/coins/images/31745/standard/token.png?1696530564',
            protocol: 'AERO', project: address === aero.usdc ? 'aero-v1' : 'aero-slipstream',
            isLP: true, isStable: false, isFed: false, decimals: 18, defillamaPoolId,
            ...values, apy, apyMean30d: yieldData?.apyMean30d, rewardDay: values.ownedAmount * (apy || 0) / 100 / 365,
        };
    }

    const share = (tvl: number, supply: BigNumber, twg: BigNumber, treasury: BigNumber) => ({
        twg: supply.isZero() ? 0 : tvl * Number(twg) / Number(supply),
        treasuryContract: supply.isZero() ? 0 : tvl * Number(treasury) / Number(supply),
    });
    const rows = [
        pool(aero.dbr, 'DOLA-DBR', [DOLA, DBR], metrics(units(dola0), units(dbr1), units(dbr1) * dbrUsd,
            { twg: principal(DOLA, DBR, dbrSqrt, dolaUsd, dbrUsd) })),
        pool(aero.inv, 'INV-DOLA', [INV, DOLA], metrics(units(dola1), units(inv0), units(inv0) * invUsd,
            { twg: principal(INV, DOLA, invSqrt, invUsd, dolaUsd) })),
    ];
    if (hasUsdcPool) {
        // Volatile ERC20 LP. Value USDC at par without adding to DOLA balances.
        const tvl = units(usdc, 6) + units(dbrUsdc) * dbrUsd;
        const [[supply], [twg], [treasury]] = holdings;
        rows.push(pool(aero.usdc, 'USDC-DBR', [USDC, DBR],
            metrics(0, units(dbrUsdc), units(usdc, 6), share(tvl, supply, twg, treasury), tvl)));
    }

    const depth = units(dbrTri) * dbrUsd + units(invTri) * invUsd;
    const tvl = units(dolaTri) * dolaUsd + depth;
    const tri = {
        ...metrics(units(dolaTri), units(dbrTri), depth, share(tvl, triSupply, triTwg, triTreasury)),
        defillamaPoolId: undefined, ignoreDefillamaLiquidity: true, apy: undefined, apyMean30d: undefined, rewardDay: 0,
        link: 'https://etherscan.io/address/' + aero.tri,
    };
    return { block, rows, tri };
}
