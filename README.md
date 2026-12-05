# Undervisited Radar — momentum x retention breakout ranker

[![make.fun](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4.svg)](https://make.fun/c/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![rank](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/hlm428/undervisited-radar/rank.svg)](https://make.fun/c/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![reward](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/hlm428/undervisited-radar/reward.svg)](https://make.fun/c/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)

Entry for the make.fun bounty [Undervisited Radar: Rank the Next Roblox Breakout](https://make.fun/c/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4) ($500, top 15 share). It ranks the Roblox games under 25,000 visits most likely to pass 100,000 visits within the 30 days after the snapshot.

## Rules

Each test hands the entry one snapshot, a JSON object with a `snapshot_date` and a `games` list. Every game carries its id, name, creator, total visits, favorites, average session length in minutes, days since release, and its daily visits for the 14 days before the snapshot. The entry reads `/input/<id>.in` and writes its answer to `/output/<id>.out`: a JSON list of at most 10 game ids, each eligible (under 25,000 visits), likeliest breakout first. An empty list is a valid answer and is the only passing answer on a week where nothing broke out. Runs are offline, 1 CPU, 1024 MB, 2 seconds per case, and both runs must write identical bytes. The hidden snapshots are simulated by make.fun, not recorded from Roblox.

## How the ranker works

A breakout needs three things at once: the game is rising, the rise is sustained rather than a one-day spike, and players stick around.

- **Platform-drift gate.** In a week where nothing broke out, the whole platform drifts down. When the median game across the snapshot has a falling log-slope and a low recent-to-earlier visits ratio, the entry outputs an empty list.
- **Sustained rate.** Each day's visits are winsorized at 4x the median of the nonzero days, and the sustained rate is the 25th percentile of the last 7 winsorized nonzero days — what the game reliably pulls on an ordinary day.
- **Momentum.** The log-linear slope of the last 7 winsorized nonzero days, clamped to [-0.06, +0.22] per day.
- **Retention.** Favorites rate and average session length, each squashed to [0, 1] and averaged, give a daily damping factor between 0.94 and 1.0.
- **Forecast.** A 30-day damped projection from the sustained rate, grown by momentum and damped by retention. A game is kept when its projected visits cover the gap to 100,000, ranked by projected coverage, ties by id.
- **Anti-spike penalties.** A day taking over 40% of the recent window's raw visits, and a peak towering over the sustained rate with the latest day already far off that peak, both scale the score down — those are one-day spikes, not demand.
- **Short-history cap.** Games with less than a full week of nonzero days in the recent window get their forecast growth capped at 10% a day: a 3–4 day trend is not evidence for a 30-day trend, and compounding a steep short-run slope would let a days-old spike outrank a steady grower.

## Run

```sh
node main.ts
```

Reads `*.in` files from `$MAKEFUN_INPUT_DIR` (default `/input`) and writes the matching `*.out` files to `$MAKEFUN_OUTPUT_DIR` (default `/output`). Node 22, standard library only, fully deterministic.

## Validation

Kit checker on the 13 public examples: ex1 1.0000, p01 0.6131, p02 0.2961, p03 0.2961, p04 0.3026, p05 0.4935, p06 0.4132, p07 0.6000, p08 0.8701, p09 0.5795, p10–p12 1.0000. `grade-local --driver process`: 76/100, 10 of 13 cases passed. Two runs write byte-identical output; about 0.25 s per case, well under the 2 s cap.
