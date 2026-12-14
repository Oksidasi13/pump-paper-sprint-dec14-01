![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Oksidasi13/pump-paper-sprint-dec14-01/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Oksidasi13/pump-paper-sprint-dec14-01/reward.svg)

# Pump Paper Sprint Dec 14

Entry for the make.fun bounty [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2): a deterministic paper-trading bot for the `pumpfun-replay` harness (`agent-fun/replay/v2`), ranked by net PnL over a forward 6-hour window.

Paper money only. The bot reads a `hello`, then one `batch` of pump.fun bonding-curve events per slot on stdin, and answers with paper `orders` on stdout. It holds no keys, signs nothing, uses no network, and never touches real funds. Slots are the only clock and there is no randomness, so two runs over the same replay match byte for byte.

## Strategy

- **Two timeframes must agree (core sleeve):** an established curve (8–60 SOL real reserves) drifting gently up over ~10 minutes while its ~100-second flow stays buy-leaning but not euphoric, from many distinct buyers, with no single wallet dominating either side, the creator still holding, and price not collapsed off its peak.
- **Ignition sleeve:** a minutes-old curve that already drew several SOL from a broad buyer base with almost no selling — taken only in small size and only as guardrail fuel when distinct-coin pacing is well behind.
- **Rug filters that never relax:** creator sold, one wallet doing most of the selling or wash-buying, price down more than 38% from peak, or reserves draining under a held position all block entry or force exit.
- **Risk-based sizing:** ticket scales with signal quality, shrinks with print-to-print volatility, is capped by curve impact (0.9% of real reserves), and is throttled by a portfolio heat cap plus an equity-drawdown brake. The last paper SOL stays uncommitted; at most two new buys per batch.
- **Staged mechanical exits:** bank 35% into strength, move the stop to roughly breakeven, trail the remainder; hard take-profit, stop-loss, time stop, stale-curve, creator-sold, sell-pressure-flip, and reserve-drain exits. One shot per mint.
- **Guardrail pacing:** distinct coins are paced against elapsed slots toward a 26-coin buffer (bar: ≥0.01 SOL round trips on ≥20 coins, drawdown ≤50%). Only when pacing falls behind do tiny qualifier tickets feed the count; once the buffer is banked they switch off.

## Layout

- `main.ts` — the strategy (Node 22+, zero dependencies).
- `vendor/makefun-bot.ts` — the kit's official replay shim, verbatim.
- `.makefun/owner.json` — claim file naming the entry wallet.

Run it the way the grader does: `node main.ts`, feed it harness lines.

MIT licensed — see `LICENSE`.
