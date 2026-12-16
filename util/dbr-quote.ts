import { BigNumber } from 'ethers';

const ceilDiv = (amount: BigNumber, divisor: number) => amount.add(divisor - 1).div(divisor);

export const getDbrBorrowQuote = async (
    principal: BigNumber,
    durationSecs: number,
    slippageBps: number,
    quote: (amount: BigNumber, exactOutput: boolean) => Promise<BigNumber>,
) => {
    const required = (cost: BigNumber) => ceilDiv(principal.add(cost).mul(durationSecs), 365 * 86400);
    const bps = 10000 - slippageBps;
    let cost = BigNumber.from(0);
    const rounding = 1e10; // round the financed cost up to 8 DOLA decimals

    // The DBR purchase is borrowed too. Cover the final debt even at the minimum fill.
    for (let i = 0; i < 12; i++) {
        const target = ceilDiv(required(cost).mul(10000), bps);
        const next = ceilDiv(await quote(target, true), rounding).mul(rounding);
        if (next.gt(cost)) {
            cost = next;
            continue;
        }
        if (!next.eq(cost) || cost.isZero()) break;

        const out = await quote(cost, false);
        const min = out.mul(bps).div(10000);
        if (min.gte(required(cost))) {
            return { dolaIn: cost.toString(), dbrOut: out.toString(), minDbr: min.toString() };
        }
        break;
    }
    throw new Error('Insufficient liquidity for this duration');
}
