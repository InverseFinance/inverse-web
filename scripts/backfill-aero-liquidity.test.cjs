const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BigNumber } = require('ethers');
const aero = require('../config/aero.js');
const { getClPositionAmounts, dbrPools, sumDbrReserves } = require('../util/aero-liquidity.ts');
const { backfill, blockAt } = require('./backfill-aero-liquidity.cjs');

test('principal includes one-sided CL positions on either side of the range', () => {
    const amounts = n => getClPositionAmounts(BigNumber.from(1000), -50, 50, BigNumber.from(2).pow(n));
    assert.ok(amounts(96).every(v => v > 0));
    assert.equal(amounts(95)[1], 0);
    assert.equal(amounts(97)[0], 0);
    assert.ok(amounts(95)[0] > amounts(96)[0]);
    assert.ok(amounts(97)[1] > amounts(96)[1]);
});

test('DBR inventory counts distinct reserve holders and rejects incomplete reads', () => {
    assert.equal(new Set(dbrPools.map(a => a.toLowerCase())).size, 6);
    assert.ok(dbrPools.includes(aero.dbr) && dbrPools.includes(aero.usdc));
    assert.equal(sumDbrReserves(dbrPools.map((_, i) => BigNumber.from(i))).toNumber(), 15);
    assert.throws(() => sumDbrReserves([]));
    assert.throws(() => sumDbrReserves(dbrPools.map(() => null)));
});

const start = Date.UTC(2026, 11, 23);
const day = 86400000;
const provider = {
    async getBlock(tag) {
        const number = tag === 'latest' ? 200000 : tag;
        const timestamp = start / 1000 + 12 * (number - 100000) + (number > 100000 ? 24 : 0);
        return { number, timestamp, hash: String(number) };
    },
};

test('block lookup selects the last block at or before the sample, including missed slots', async () => {
    const latest = await provider.getBlock('latest');
    for (const [offset, block] of [[-1, 99999], [0, 100000], [35999, 100000], [36000, 100001]]) {
        assert.equal((await blockAt(provider, latest, start + offset)).number, block);
    }
});

const history = 'liquidity-history-version-1';
const meta = history + '-chunks-meta';
const chunk = history + '-chunk-0';
const daily = 'liquidity-snapshot-2026-12-23-version-1';
const revision = 'liquidity-history-revision-version-1';
const other = { address: aero.dbr, chainId: '8453', tvl: 100 };
const sample = {
    timestamp: start, firmBorrows: 123, liquidity: [
        other, { address: aero.tri, chainId: '1', tvl: 572154, apy: 1.2 },
        { address: aero.dbr.toLowerCase(), chainId: '1', tvl: 10 },
    ],
};
const entries = [
    { ...sample, timestamp: start - day }, sample,
    { ...sample, timestamp: start + 8 * day },
    { ...sample, timestamp: start + 9 * day, aeroBlock: 164798 },
];
const read = async (_, block) => ({
    block, tri: { tvl: 9.77, apy: undefined },
    rows: [aero.dbr, aero.inv].map(address => ({ address, chainId: '1', name: address, tvl: 300000, ownedAmount: 250000 })),
});

function fixture(conflict = false) {
    const db = {
        [meta]: JSON.stringify({ nbChunks: 1 }),
        [chunk]: JSON.stringify({ data: { entries } }),
        [daily]: JSON.stringify({ data: { ...sample, liquidityApiVersion: 'old' } }),
    };
    const watched = new Set();
    const client = {
        watch(...args) { const done = args.pop(); args.forEach(key => watched.add(key)); done(null, 'OK'); },
        mget(...args) { const done = args.pop(); done(null, args.map(key => db[key] ?? null)); },
        multi() {
            const changes = {};
            return {
                set(key, value) { changes[key] = value; },
                exec(done) {
                    assert.ok([meta, chunk, daily, revision].every(key => watched.has(key)));
                    if (conflict) return done(null, null);
                    Object.assign(db, changes);
                    done(null, Object.keys(changes).map(() => 'OK'));
                },
            };
        },
    };
    return { client, db };
}

test('dry run, apply after a delayed deployment, daily copy, cache rotation and safe rerun', async () => {
    const { client, db } = fixture();
    const before = { ...db };
    assert.equal(await backfill(client, provider, false, read), 2);
    assert.deepEqual(db, before);
    let backup;
    assert.equal(await backfill(client, provider, true, read, (_, content) => { backup = JSON.parse(content); }), 2);
    assert.equal(backup[chunk], before[chunk]);
    assert.equal(backup[daily], before[daily]);
    const [old, repaired, later, live] = JSON.parse(db[chunk]).data.entries;
    assert.deepEqual(old, entries[0]);
    assert.deepEqual(live, entries[3]);
    assert.equal(repaired.firmBorrows, sample.firmBorrows);
    assert.equal(repaired.aeroBlock, 100000);
    assert.ok(later.aeroBlock > repaired.aeroBlock);
    assert.deepEqual(repaired.liquidity[0], other);
    assert.equal(repaired.liquidity[1].tvl, 9.77);
    assert.equal(repaired.liquidity[1].apy, undefined);
    assert.equal(repaired.liquidity.length, 4);
    assert.deepEqual(JSON.parse(db[daily]).data, { ...repaired, liquidityApiVersion: 'old' });
    assert.ok(JSON.parse(db[revision]).data);
    const after = { ...db };
    assert.equal(await backfill(client, provider, true, read, assert.fail), 0);
    assert.deepEqual(db, after);
});

test('a conflicting write, missing chunk or failed archive read aborts the update', async () => {
    const { client, db } = fixture(true);
    const before = { ...db };
    await assert.rejects(backfill(client, provider, true, read, () => {}), /transaction failed/);
    await assert.rejects(backfill(client, provider, true, async () => { throw new Error('archive'); }, assert.fail), /archive/);
    assert.deepEqual(db, before);
    delete db[chunk];
    await assert.rejects(backfill(client, provider, true, read, assert.fail), /Incomplete history/);
});

test('TWG NFTs use pair and spacing, count staked IDs once and ignore external TVL', async () => {
    const { utils, constants } = require('ethers');
    const { readAeroLiquidity } = require('../util/aero-liquidity.ts');
    const mc = new utils.Interface([
        'function aggregate3((address target,bool allowFailure,bytes callData)[]) returns ((bool,bytes)[])',
    ]);
    const dola = '0x865377367054516e17014CcdED1e7d814EDC9ce4';
    const dbr = '0xAD038Eb671c44b853887A7E32528FaB35dC5D710';
    const position = (spacing, liquidity) => utils.defaultAbiCoder.encode(
        ['uint96', 'address', 'address', 'address', 'int24', 'int24', 'int24', 'uint128', 'uint256', 'uint256', 'uint128', 'uint128'],
        [0, constants.AddressZero, dola, dbr, spacing, -50, 50, utils.parseEther(liquidity), 0, 0, 0, 0]);
    const word = value => utils.defaultAbiCoder.encode(['uint256'], [value]);
    const unit = word(utils.parseEther('1'));
    const slot = utils.defaultAbiCoder.encode(['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'bool'],
        [BigNumber.from(2).pow(96), 0, 0, 0, 0, true]);
    const stages = [
        [unit, unit, utils.defaultAbiCoder.encode(['int56[]', 'uint160[]'], [[0, 0], [0, 0]]), unit,
            slot, slot, word(1), word(0), word(2),
            unit, unit, unit, unit, word(0), unit, unit, unit, word(0), unit, word(0), word(0)],
        [word(11), word(12), utils.defaultAbiCoder.encode(['uint256[]'], [[11, 13]])],
        [position(50, '100'), position(1, '10000'), position(50, '100')],
    ];
    const rpc = { async call({ to, data }, block) {
        assert.equal(block, 123);
        assert.equal(to, '0xcA11bde05977b3631167028862bE2a173976CA11');
        const [calls] = mc.decodeFunctionData('aggregate3', data);
        const outputs = stages.shift();
        assert.equal(calls.length, outputs.length);
        assert.ok(calls.every(call => !call.allowFailure));
        return mc.encodeFunctionResult('aggregate3', [outputs.map(output => [true, output])]);
    } };
    const { rows, tri } = await readAeroLiquidity(rpc, 123, [{ pool: aero.yieldIds[aero.dbr], apy: 3, tvlUsd: 90000 }]);
    assert.equal(stages.length, 0);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].tvl, 2);
    assert.equal(rows[0].apy, 3);
    assert.ok(Math.abs(rows[0].ownedAmount - 400 * (1 - 1.0001 ** -25)) < 1e-10);
    assert.equal(rows[1].ownedAmount, 0);
    assert.equal(tri.tvl, 3);
    assert.equal(tri.apy, undefined);
});
