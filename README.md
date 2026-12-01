# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/wenwijaya/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/wenwijaya/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A BTC scalp bot for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty. It trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars with $1,000 of paper money: a buy-only core that builds to 70% of equity in $100 tranches and rides the drift, plus a dip-buy / bounce-sell satellite ($120 lots, at most $360 held) that supplies the trade count. No shorts, no leverage, deterministic integer math, no clock or randomness.

## Run it

```sh
node main.ts
```

Grade it locally against the dev window with the kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-4h-20261201-1000 --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
