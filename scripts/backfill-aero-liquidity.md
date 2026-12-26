# Repair the Aero liquidity history

Deploy the API first. The daily job records `aeroBlock` on new snapshots. The repair selects saved liquidity samples starting **23 December 2026 UTC** that lack that marker, including any added while the PR was open. The 22 December sample predates the migration. No end date or NFT list needs updating.

Use Node 22.18+ with the repository dependencies installed. Supply `ETHEREUM_ARCHIVE_RPC_URL` (Ethereum mainnet with historical state) and `REDIS_NEW_URL` for the intended environment through the operator's secret manager. Run from a private writable directory outside the checkout with the script's absolute path if needed. Schedule the apply step away from the daily liquidity job and any other history writes.

1. Check that `/api/transparency/liquidity` has an `aeroBlock` and both CL50 rows.
2. Run `node scripts/backfill-aero-liquidity.cjs` for a read-only preview. Each line shows the snapshot time, block, Curve 81 TVL and each Aero pool's TVL and owned principal in USD. On 23 December the first block should be 26,690,529. Expect about $9.77 on Curve and $289,977 TVL with $243,682 owned on Aero DOLA/DBR.
3. Confirm the dates and amounts. Run `node scripts/backfill-aero-liquidity.cjs --apply` once. Keep the resulting `liquidity-before-aero-*.json` backup private. The script watches Redis for concurrent changes and updates the history chunks, matching daily copies and cache revision in one transaction. The aggregate and per-pool APIs rebuild on their next request.
4. Repeat the preview and expect zero pending snapshots. Check `/api/transparency/liquidity-histo?chainId=1&excludeCurrent=true` and `/api/transparency/lp-histo?address=0x602462247fF487FBf3E091f98D505F73a205e3A0&excludeCurrent=true`. Confirm the original 22 December point remains intact.

Each sample uses the last block at or before its timestamp. TVL includes everyone. Owned CL principal uses TWG's wallet and gauge positions, including out-of-range assets and excluding uncollected fees. USDC is valued at par. Historical APYs are left unset. This does not synthesize missing days or rewrite the separate DBR circulating supply series.

If Redis changes or a read fails, inspect the preview again before retrying. For rollback, pause history writes and compare the current history with the backup first. The backup maps the original Redis keys to their raw values. Restore those values together in a transaction, removing the revision key if it was absent. The original chunk count controls which chunks are read. Preserve any new samples recorded since the repair.

Run the offline tests with `node --test scripts/backfill-aero-liquidity.test.cjs`.
