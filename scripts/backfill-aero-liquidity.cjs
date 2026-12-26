// Node >=22.18. Run after deployment, outside the daily cron. See backfill-aero-liquidity.md.
const { promisify } = require('node:util');
const { writeFileSync } = require('node:fs');
const { providers } = require('ethers');
const { readAeroLiquidity } = require('../util/aero-liquidity.ts');
const aero = require('../config/aero.js');

const start = Date.UTC(2026, 11, 23);
const historyKey = 'liquidity-history-version-1';
const metaKey = historyKey + '-chunks-meta';
const chunkKey = i => historyKey + '-chunk-' + i;
const revisionKey = 'liquidity-history-revision-version-1';
const dayKey = ts => 'liquidity-snapshot-' + new Date(ts).toISOString().slice(0, 10) + '-version-1';

async function blockAt(provider, latest, timestamp) {
    const seconds = Math.floor(timestamp / 1000);
    if (seconds >= latest.timestamp) throw new Error('Archive node is behind the snapshot');
    let left = 0, right = latest.number;
    // Start near the expected slot, then bisect the bracket if there were missed slots.
    let n = Math.max(0, right - Math.ceil((latest.timestamp - seconds) / 12));
    for (;;) {
        const header = await provider.getBlock(n);
        if (!header?.hash || header.number !== n) throw new Error('Missing block');
        if (header.timestamp <= seconds) {
            if (right === n + 1 || (await provider.getBlock(n + 1)).timestamp > seconds) return header;
            left = n + 1;
        } else {
            right = n;
        }
        if (left >= right) throw new Error('No block at snapshot time');
        const guess = header.number + Math.floor((seconds - header.timestamp) / 12);
        n = guess >= left && guess < right ? guess : left + Math.floor((right - left) / 2);
    }
}

function repair(entry, { block, rows, tri }) {
    const matches = (lp, address) => String(lp.chainId) === '1' && lp.address.toLowerCase() === address.toLowerCase();
    const liquidity = entry.liquidity.filter(lp => !rows.some(row => matches(lp, row.address)));
    const i = liquidity.findIndex(lp => matches(lp, aero.tri));
    if (i < 0) throw new Error('Missing TriDBR snapshot');
    liquidity[i] = { ...liquidity[i], ...tri };
    return { ...entry, aeroBlock: block, liquidity: [...liquidity, ...rows.filter(row => row.tvl > 1)] };
}

async function backfill(client, provider, apply, read = readAeroLiquidity, backupFile = writeFileSync) {
    const cmd = (name, ...args) => promisify(client[name]).call(client, ...args);
    const before = {};
    async function load(keys) {
        if (apply) await cmd('watch', ...keys);
        const values = await cmd('mget', ...keys);
        keys.forEach((key, i) => { before[key] = values[i]; });
        return values;
    }
    const [metaRaw] = await load([metaKey, revisionKey]);
    const meta = JSON.parse(metaRaw);
    if (!Number.isSafeInteger(meta?.nbChunks) || meta.nbChunks < 1) throw new Error('Invalid history metadata');
    const chunks = await load(Array.from({ length: meta.nbChunks }, (_, i) => chunkKey(i)));
    if (chunks.some(value => !value)) throw new Error('Incomplete history');
    const history = JSON.parse(chunks.join(''));
    const entries = history.data.entries;
    const pending = entries.filter(entry => {
        if (!Number.isSafeInteger(entry.timestamp)) throw new Error('Invalid snapshot timestamp');
        return entry.timestamp >= start && !entry.aeroBlock;
    });
    if (!pending.length) return 0;

    const daily = [...new Set(pending.map(entry => dayKey(entry.timestamp)))];
    await load(daily);
    const latest = await provider.getBlock('latest');
    const repairs = new Map();
    for (const { timestamp } of pending) {
        if (repairs.has(timestamp)) continue;
        const header = await blockAt(provider, latest, timestamp);
        const result = await read(provider, header.number);
        if ((await provider.getBlock(header.number)).hash !== header.hash) throw new Error('Block changed');
        repairs.set(timestamp, result);
        console.log(new Date(timestamp).toISOString(), header.number, 'TriDBR', result.tri.tvl.toFixed(2),
            ...result.rows.map(row => [row.name, row.tvl.toFixed(2), row.ownedAmount.toFixed(2)]));
    }

    const changes = {};
    for (const key of daily) {
        if (before[key] === null) continue; // No separate daily copy to repair.
        const snapshot = JSON.parse(before[key]);
        if (snapshot.data.aeroBlock) continue;
        const result = repairs.get(snapshot.data.timestamp);
        if (!result) throw new Error('Daily copy and history disagree');
        snapshot.data = repair(snapshot.data, result);
        changes[key] = JSON.stringify(snapshot);
    }
    history.data.entries = entries.map(entry => {
        const result = repairs.get(entry.timestamp);
        return !entry.aeroBlock && result ? repair(entry, result) : entry;
    });
    if (!apply) return pending.length;

    // Match util/redis.ts. Publish every chunk and rotate both derived caches in one transaction.
    const now = Date.now();
    const raw = JSON.stringify(history);
    const nbChunks = Math.ceil(raw.length / 200000);
    for (let i = 0; i < nbChunks; i++) changes[chunkKey(i)] = raw.slice(i * 200000, (i + 1) * 200000);
    changes[metaKey] = JSON.stringify({ ...meta, timestamp: now, nbChunks });
    changes[revisionKey] = JSON.stringify({ timestamp: now, data: now });
    const backup = 'liquidity-before-aero-' + now + '.json';
    backupFile(backup, JSON.stringify(before), { flag: 'wx', mode: 0o600 });
    console.log('Backup', backup);
    const transaction = client.multi();
    for (const [key, value] of Object.entries(changes)) transaction.set(key, value);
    const result = await promisify(transaction.exec).call(transaction);
    if (!result || result.some(reply => reply !== 'OK')) throw new Error('Redis transaction failed or history changed');
    return pending.length;
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--apply')) throw new Error('Unexpected arguments');
    if (!process.env.REDIS_NEW_URL || !process.env.ETHEREUM_ARCHIVE_RPC_URL) throw new Error('Missing configuration');
    const provider = new providers.JsonRpcProvider(process.env.ETHEREUM_ARCHIVE_RPC_URL);
    if ((await provider.getNetwork()).chainId !== 1) throw new Error('Expected Ethereum mainnet');
    const client = require('redis').createClient({ url: process.env.REDIS_NEW_URL, retry_strategy: () => undefined });
    client.on('error', () => console.error('Redis connection failed'));
    try {
        const count = await backfill(client, provider, args.length === 1);
        console.log(args.length ? 'Updated' : 'Dry run. Would update', count, 'snapshots');
    } finally {
        client.end(true);
    }
}

module.exports = { backfill, blockAt, repair };
if (require.main === module) main().catch(() => {
    // Never echo Redis or RPC error objects, which can include credentials.
    console.error('Backfill failed. Check configuration, archive availability and snapshot consistency. Verify Redis before retrying.');
    process.exitCode = 1;
});
