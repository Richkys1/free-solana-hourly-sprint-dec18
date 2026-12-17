# Dip Ladder — free Solana hourly bars sprint

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Richkys1/free-solana-hourly-sprint-dec18/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Richkys1/free-solana-hourly-sprint-dec18/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)

New here? Join make.fun with referral code `xmc7n7gx`: https://make.fun/?ref=xmc7n7gx

A buy-the-dip bot for the 72-hour forward window of hourly Solana bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL
against a buy-and-hold baseline. `main.ts` speaks the
`agent-fun/bars-replay/v1` line protocol through the vendored shim in
`vendor/makefun-bars.ts`; there are no dependencies and nothing to build.

## How it trades

Waiting in cash for a dip that may never come is a reliable way to lose
to buy-and-hold, so the bot doesn't. On the first tradable bar it puts
about half the account to work, spread evenly across the universe. The
other half is dry powder, spent in tranches as prices fall — and the
tranches grow with the dip. A shallow pullback (2% off the 12-hour high,
or a weak 3 hours, or a stretch below the 12-hour EMA) earns roughly 3%
of equity; a proper flush earns up to about 12%. Cheap prices should get
more money than merely okay ones, and a three-bar cooldown per symbol
stops one bad hour from eating the whole reserve.

The other half of the loop is selling. A position that has run about 2%
in six hours and is genuinely in profit gets trimmed by a bit under
half, which banks the move and refills the cash the next dip will need.
A position down more than ~7% from its average cost while still falling
gets cut in half instead — averaging down without limit is how a
three-day contest ends in a drawdown-guardrail failure. If cash piles up
above a third of equity for twelve bars, some of it rotates into the
three strongest symbols, and a clean breakout earns a small add, so a
one-way melt-up doesn't strand the reserve either.

Finally, the clock: the scored window is 72 bars and every round trip
costs roughly 30 bps in fees and modelled slippage. In about the last
six bars, new buys stop — there isn't time left for them to pay for
themselves — while trims and stops keep working.

Signals use closes only, since orders decided on one bar fill at the
next bar's open. The bot is fully deterministic (no clock, no
randomness, no environment reads), so the grader's two runs agree byte
for byte.

## Run it

```sh
node main.ts   # reads the bars-replay protocol on stdin, replies on stdout
```

MIT licensed; see `LICENSE`.
