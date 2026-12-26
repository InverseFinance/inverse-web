// Ethereum. Shared with the standalone history repair (no app configuration required).
const dbr = '0x602462247fF487FBf3E091f98D505F73a205e3A0';
const inv = '0x7C02F65D82C201468e3A2379d448A9E418072Ed9';
const usdc = '0x8F975432682c2C96f6bA600221eE449cE4209EB5';
const dbrYieldId = '7014a6d0-4bdb-5643-83b3-310d67ca8cc4';
const invYieldId = '954536c8-3e50-5a24-b876-ad63bab02e0c';
const poolLink = address => `https://app.aero.xyz/pools/1-${address}`;

module.exports = {
    dbr, inv, usdc, poolLink,
    nft: '0x4857DB576eE0e45F10525eC59527BfD10beeC60b',
    tri: '0x66da369fC5dBBa0774Da70546Bd20F2B242Cd34d',
    dolaFeed: '0x6255981e2a1EBeA600aFC506185590eD383517be',
    invFeed: '0x4C871E951228c2f7224416C921e742a86Ef8EECB',
    yieldIds: { [dbr]: dbrYieldId, [inv]: invYieldId },
    yieldLinks: {
        [dbrYieldId]: poolLink(dbr),
        [invYieldId]: poolLink(inv),
    },
};
