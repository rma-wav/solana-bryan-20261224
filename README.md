# Breadth-Gated Vol-Scaled Momentum — Solana 1H Bar Paper Sprint

[![make.fun · u-bryanphan-solana-1h-bar-paper-fa2d5333](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/rma-wav/solana-bryan-20261224/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/rma-wav/solana-bryan-20261224/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic, long-only paper-trading bot for the `bars-replay/v1` harness: 72 hourly bars, a 7-asset Solana universe, $10k paper capital, ranked on net PnL against a buy-and-hold baseline, with guardrails of at least 8 trades and at most 25% drawdown.

## Method

The strategy (`main.ts`, written from scratch for this contest) is built around one observation: at a 72-bar horizon with a ~0.7% round-trip cost (fees, adverse slippage, pool impact), churn is the enemy and cross-sectional selection is the edge.

- **Short-lookback momentum score.** Each asset is scored on 3h / 8h / 18h returns (each divided by sqrt(horizon) so the legs are comparable, weighted toward the 8h leg) plus a small EMA12 trend term. Assets with a sharply negative 3h return are vetoed — no catching falling knives.
- **Breadth gate.** The fraction of the universe with a positive 8h return sets gross exposure: 95% when at least 5 of 7 are up, 70% at 3–4 of 7, 25% otherwise. In a broad fall, cash beats buy-and-hold; in a broad rise, near-full exposure is required or cash drag plus fees lose to the baseline.
- **Top-3 concentration, volatility-scaled weights.** Only the three best scores are held, weighted by score / (hourly volatility + floor) with per-name caps that relax when fewer names qualify, so the book can always reach its breadth-implied exposure.
- **Fee-aware rebalancing.** Allocation changes only every 6 scored bars, only when the weight gap exceeds 5% of equity, and incumbents get a score bonus so a challenger must be clearly better before a rotation fee is spent. The first entry is staged at 60% when history is thin (no warm-up), full size when 10+ closes per name are available.
- **Risk exits every bar.** A trailing stop off the post-entry peak close (wider for volatile names, tighter after bar 60 to lock gains) and a 7% hard stop versus average cost bound drawdown far inside the 25% guardrail.
- **Min-trades insurance.** If confirmed plus in-flight fills are still below the 8-trade guardrail at bars 42 / 54 / 62 checkpoints, one small probe or slice rotation tops the count up — a few dollars of fees versus disqualification.
- **Execution hygiene.** Buys respect cash, harness weight room, minimum notional, and a modelled pool-impact budget (oversized buys shrink toward it); slippage caps are tighter for buys (140 bps) than exits (220 bps), because being stuck in a falling position is worse than paying to leave. No fresh names are opened after bar 60 — they would not have time to earn back their entry fee — and no buys after bar 68.
- **Determinism.** No clock, randomness, network, or environment reads in the strategy; every decision is a pure function of the bars and fills received, so two runs produce byte-identical replies.

`vendor/makefun-bars.ts` is the kit's harness adapter (wire protocol, order validation, impact model); `tools/backtest.ts` is the kit's synthetic-tape backtester.

## Run

Requires Node.js 22.18 or newer (runs TypeScript directly, no dependencies):

```sh
node main.ts            # speaks bars-replay/v1 on stdin/stdout
node tools/backtest.ts  # synthetic tapes: 4 regimes x 5 seeds, warm-up on/off
```

On the kit's single-asset synthetic tapes (rising / falling / chopping / crash-recover, 25 bps fee, 10 bps slippage, $2M pool), the bot finished with min 8 trades and worst max drawdown 8.16% across all 20 tapes, byte-identical replies on a repeated tape, large outperformance versus buy-and-hold in falling tapes, and lagging buy-and-hold in strongly rising single-asset tapes where its breadth gate and stops trade upside for drawdown control. The live contest's 7-asset cross-section is where the top-3 selection is designed to earn its excess return.

## License

MIT
