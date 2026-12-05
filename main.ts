// Undervisited Radar — rank the next Roblox breakout.
//
// Reads one snapshot of Roblox game records and writes a ranked shortlist
// of at most 10 game ids (visits < 25,000) most likely to pass 100,000
// visits within the 30 days after the snapshot, likeliest first.
//
// I/O (per the kit's RULES.txt — files, not stdin/stdout):
//   - Harness mode: read /input/<id>.in, write /output/<id>.out. The
//     process driver mounts those as MAKEFUN_INPUT_DIR /
//     MAKEFUN_OUTPUT_DIR, so read those first and fall back to
//     /input / /output.
//   - Local mode: `node main.ts <snapshot.json> <answer.json>`.
//
// Ranking (deterministic; standard library only; no network, no clock):
//   1. Platform-drift gate over ALL games: median least-squares slope of
//      log(daily visits) vs day index over nonzero days, and median ratio
//      (sum of last 7 daily visits + 10) / (sum of first 7 + 10). If the
//      median slope < -0.014 AND the median ratio < 0.94, the whole
//      platform is drifting down and nothing is picked (empty list).
//   2. Per eligible game: winsorize daily visits at 4x the median of its
//      nonzero days; sustained rate R is the 25th percentile of its last
//      7 winsorized nonzero days.
//   3. Momentum: least-squares slope of log(winsorized daily visits) vs
//      day index over those last 7 nonzero days, clamped to
//      [-0.06, +0.22]; growth factor g = exp(slope).
//   4. Retention from favorites rate and session length gives a decay
//      factor for the growth.
//   5. Project 30 days of damped growth; score = projected /
//      max(1, 100000 - visits), scaled down when a single day
//      dominates the recent window (a one-day spike, not sustained
//      demand) or when the window has already fallen off its peak.
//      Keep score >= 1.0, sort by score descending, ties by id
//      ascending, take at most 10.

import * as fs from "node:fs";
import * as path from "node:path";

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
}

interface Snapshot {
  snapshot_date?: string;
  games: Game[];
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Median: the middle value, or the mean of the two middles for even counts.
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Least-squares slope of ys against xs. Returns 0 when undefined.
function leastSquaresSlope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return 0;
  return (n * sxy - sx * sy) / denom;
}

function rank(snapshot: Snapshot): string[] {
  const games: Game[] = snapshot.games ?? [];

  // 1. Platform-drift gate, computed over ALL games in the snapshot.
  const slopes: number[] = [];
  const ratios: number[] = [];
  for (const game of games) {
    const daily = game.daily_visits ?? [];
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < daily.length; i++) {
      if (daily[i] > 0) {
        xs.push(i);
        ys.push(Math.log(daily[i]));
      }
    }
    slopes.push(leastSquaresSlope(xs, ys));
    const first7 = daily.slice(0, 7).reduce((a, b) => a + b, 0);
    const last7 = daily.slice(-7).reduce((a, b) => a + b, 0);
    ratios.push((last7 + 10) / (first7 + 10));
  }
  if (median(slopes) < -0.014 && median(ratios) < 0.94) return [];

  // 2-5. Score each eligible game (visits < 25,000).
  const scored: { id: string; score: number }[] = [];
  for (const game of games) {
    if (!(game.visits < 25000)) continue;
    const daily = game.daily_visits ?? [];
    const nonzero = daily.filter((v) => v > 0);
    if (nonzero.length === 0) continue;

    // Winsorize each day at 4x the median of the nonzero days.
    const base = median(nonzero);
    const winsorized = daily.map((v) => Math.min(v, 4 * base));

    // Last 7 winsorized nonzero days, in day order.
    const tail: { idx: number; val: number }[] = [];
    for (let i = 0; i < winsorized.length; i++) {
      if (winsorized[i] > 0) tail.push({ idx: i, val: winsorized[i] });
    }
    const last7 = tail.slice(-7);
    if (last7.length === 0) continue;

    // Sustained rate R: 25th percentile of the last 7 winsorized nonzero
    // days (sorted ascending, index floor((n - 1) / 4)).
    const sortedVals = last7.map((t) => t.val).sort((a, b) => a - b);
    const r0 = sortedVals[Math.floor((sortedVals.length - 1) / 4)];
    if (r0 <= 0) continue;

    // Momentum: slope of log(winsorized daily visits) vs day index over
    // the last 7 winsorized nonzero days, clamped, as a growth factor.
    const momentum = leastSquaresSlope(
      last7.map((t) => t.idx),
      last7.map((t) => Math.log(t.val)),
    );
    const g = Math.exp(clamp(momentum, -0.06, 0.22));

    // Retention: favorites rate and session length, each clamped to [0, 1].
    const favRate = game.favorites / Math.max(1, game.visits);
    const ret =
      0.5 * clamp((favRate - 0.02) / 0.06, 0, 1) +
      0.5 * clamp((game.avg_session_min - 8) / 12, 0, 1);
    const decay = 0.94 + 0.06 * ret;

    // Project 30 days of damped growth.
    let projected = 0;
    let r = r0;
    let damp = 1;
    for (let t = 0; t < 30; t++) {
      projected += r;
      r *= 1 + (g - 1) * damp;
      damp *= decay;
    }
    // Spike-share penalty: when a single day dominates the recent
    // window, the growth is a one-day spike, not sustained demand.
    // (One day is 1/n of the window by construction for a young game,
    // so this only applies with at least 4 nonzero days in the window.)
    const rawLast7 = last7.map((t) => daily[t.idx]);
    const rawSum = rawLast7.reduce((a, b) => a + b, 0);
    const rawPeak = Math.max(...rawLast7);
    const share = rawSum > 0 ? rawPeak / rawSum : 0;
    let spikeFactor = 1;
    if (last7.length >= 4 && share > 0.4) {
      spikeFactor = clamp((0.55 - share) / 0.15, 0, 1);
    }
    // Spike-decay penalty: when the peak towers over the sustained rate
    // and the most recent day has already fallen well off that peak, the
    // spike is over and the projected growth will not materialize.
    const lastRaw = rawLast7[rawLast7.length - 1];
    const decayRatio = rawPeak > 0 ? lastRaw / rawPeak : 1;
    const peakRatio = rawPeak / Math.max(1, r0);
    let decayFactor = 1;
    if (last7.length >= 4 && peakRatio > 2.5 && decayRatio < 0.7) {
      decayFactor = clamp(decayRatio / 0.7, 0, 1);
    }
    const score =
      (projected / Math.max(1, 100000 - game.visits)) *
      spikeFactor *
      decayFactor;
    if (score >= 1.0) scored.push({ id: game.id, score });
  }

  scored.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  return scored.slice(0, 10).map((s) => s.id);
}

function main(): void {
  const args = process.argv.slice(2);
  let inputPath: string;
  let outputPath: string;
  if (args.length >= 2) {
    inputPath = args[0];
    outputPath = args[1];
  } else {
    const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
    const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
    const files = fs.readdirSync(inputDir).filter((f) => f.endsWith(".in")).sort();
    if (files.length === 0) throw new Error(`no .in file found in ${inputDir}`);
    const name = files[0];
    inputPath = path.join(inputDir, name);
    outputPath = path.join(outputDir, name.replace(/\.in$/, ".out"));
  }
  const snapshot = JSON.parse(fs.readFileSync(inputPath, "utf8")) as Snapshot;
  const ranked = rank(snapshot);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify({ ranked }) + "\n", "utf8");
}

main();
