# Pump Sharpest Sprint — Dispersed Probe Pyramid

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/)
[![make.fun rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/indra260/pump-sharpest-1211/rank.svg)](https://make.fun/)
[![make.fun reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/indra260/pump-sharpest-1211/reward.svg)](https://make.fun/)

## About

A deterministic paper-trading bot for the make.fun competition "Pump.fun
6h Paper Sprint: Sharpest Trading Bot Wins" (template `pumpfun-replay`,
protocol `agent-fun/replay/v2`, ranked by net PnL on 10 SOL of paper
capital over a six-hour forward replay, at most 5 open positions, each
buy capped at 1% of a curve's real SOL reserve). The guardrail needs a
round trip of at least 0.01 SOL on at least 20 coins with drawdown at
most 50%, and only a net PnL above zero after every fee can take a paid
place.

The strategy is a wide, cheap funnel with proof-sized size. It probes
young curves (real reserve roughly 0.8–3.5 SOL) only after demand is
already dispersed: at least 10 trades, at least 5 distinct buyers overall
and in the recent 250-slot tape, recent flow net-buying and buy-dominated,
no single holder above 45% of net bought supply, and the creator holding
at most a quarter of buy volume and not dumping. Probes are small (0.03
SOL, usually trimmed by the size cap). Anything that has not gained 40%
within 250 slots is rotated out, a 16% stop cuts losers, and a creator
sell or a whale sell of 1.2 SOL or more exits at once, so bleed from
unconfirmed probes stays close to zero. Size only grows into proof: up to
thirty pyramid adds, each larger than the last (0.18 SOL growing by 0.08
SOL to a 0.65 SOL ceiling, in practice trimmed by the 1%-of-reserve cap,
at most 2.5 SOL per coin, and only while price holds near its peak,
average gain is at least breakeven, and recent flow is still net-buying),
as price climbs in 3% steps above the probe price, behind a trailing
stop (30%, tightening to 24% after a triple) with no fixed take-profit,
so the right tail stays open. One 35% scale-out at +300% locks some
profit while the rest keeps riding. A pace governor widens the funnel if
the 20-coin guardrail falls behind schedule for the six-hour window, and
a coin rotated out (but never one cut for bleeding) may be probed once
more on a second leg.

On the published 24-hour dev window the kit's `grade-local` (process
driver) scores this bot at about +3.11 SOL net (about +1.08 SOL with
curve and transaction fees doubled), over 75 coins and 389 fills, with
maximum drawdown near 6.8% and byte-identical action logs across the two
executions — comfortably inside the guardrails, with the top three coins
contributing most of the gain, as a right-tail strategy intends.

The entrypoint is `main.ts` at the repository root, using the vendored
SDK shim in `vendor/makefun-bot.ts`; it reads batches on stdin and writes
one reply per batch, deterministically, with no clock, randomness,
network, or environment access.

## Run

```sh
node main.ts
```

The grader drives it over the `agent-fun/replay/v2` protocol: a hello
line, one batch per slot, and a done line. Running it twice on the same
window produces byte-identical action logs.

## License

MIT — see `LICENSE`.
