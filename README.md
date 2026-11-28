# u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/nguyenhuong74/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/nguyenhuong74/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A steady-harvest paper-trading bot for pump.fun bonding curves. It is scored on hourly Sharpe ratio over a 6-hour replay, so it optimises for a smooth equity curve: a small number of diversified round trips with a trailing exit, not moonshots and not churn.

How it trades:

- **Entry:** a fresh coin is judged while it is young (under ~24 minutes old, at least 3 trades seen). It enters only when the price is up 0–30% from its first trade price (buying pressure that has not already run away), at least half of its last 6 trades are buys, and its real SOL reserve has reached 3 SOL — sustained buying, not a first-trade spike, and the 1% size cap then admits the full stake.
- **Size:** 0.02 SOL per coin, one entry per coin, at most 5 open positions. If a first buy ever lands below the cap, later rungs top it up as the real reserve grows 25%, so every completed round trip buys at least 0.01 SOL.
- **Exit:** the bot remembers the best mark each position ever reached and sells the whole holding when the mark falls 8% below that peak (a trailing stop), or after about 100 minutes held, whichever comes first. There is no fixed take-profit and no fixed stop-loss: on this data a fixed stop chops roughly 70% of entries before they ever rise, while the trailing stop turns a coin's peak into a realised gain — a coin that pumps 50% and retraces is sold near +35%.
- **Costs:** curve fees run ~1.25% per side plus flat transaction fees; the trailing exit is sized to clear them before a trade pays.
- **Safety:** never more than one buy per coin per reply, never a buy while another buy for the same coin is pending, never a buy for a coin being sold in the same batch, and never a second sell while one is pending — so no order is ever rejected for oversizing or overselling.

Why this shape: a fill lands two slots after the decision, and by then the price has already jumped a median +15% past the surge trade that triggered the entry, so buying the surge buys the top. The only entries that pay on the dev window are the ones with real reserves behind them, held long enough for the peak to form and exited on the retrace.

## Run it

```sh
node main.ts
```

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout (Node 22+, stdlib only, no network, no secrets). The `vendor/makefun-bot.ts` shim is the kit's bot shim, copied unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?ref=nguyenhuong74&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
