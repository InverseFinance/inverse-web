import { BigNumber } from 'ethers';
import { parseEther } from 'ethers/lib/utils';
import { getDbrBorrowQuote } from '../../util/dbr-quote';

describe('DBR auto-buy', () => {
    const quote = async (amount: BigNumber, exactOutput: boolean) =>
        exactOutput ? amount.add(24).div(25) : amount.mul(25);

    it.each([1, 90, 365])('covers principal and DBR cost for %i days at the minimum fill', async days => {
        const debt = parseEther('4000.000000000000000001');
        const { dolaIn, dbrOut, minDbr } = await getDbrBorrowQuote(debt, days * 86400, 30, quote);
        expect(BigNumber.from(minDbr).mul(365).gte(debt.add(dolaIn).mul(days))).toBe(true);
        expect(BigNumber.from(dbrOut).mul(9970).div(10000).toString()).toBe(minDbr);
    });

    it('rejects a partial fill', async () => {
        const partial = async (amount: BigNumber, exactOutput: boolean) =>
            exactOutput ? quote(amount, true) : BigNumber.from(1);
        await expect(getDbrBorrowQuote(parseEther('4000'), 90 * 86400, 30, partial)).rejects.toThrow();
    });
});
