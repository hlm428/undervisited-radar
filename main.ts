// Undervisited Radar — momentum x retention breakout ranker.
//
// Reads one Roblox snapshot (JSON: {"snapshot_date", "games": [...]}) from
// /input/<id>.in and writes {"ranked": [...]} to /output/<id>.out, as the
// competition harness mounts it (on the process driver the same mounts
// arrive as MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR). For local testing pass
// the paths directly:
//   node main.ts <snapshot.json> <answer.json>
//
// Ranking (fully deterministic: no randomness, no clock, no network):
//  1. Platform-drift gate. A week where nothing breaks out is "slower and
//     weaker still": the whole platform drifts down. If the median
//     log-slope of daily visits over ALL games is below -0.014/day AND the
//     median last-7-days / first-7-days visit ratio is below 0.94, the
//     answer is the empty list (an empty list scores 1 on a no-breakout
//     week and any pick scores 0).
//  2. Eligibility. Only games with total visits under 25,000 may be named.
//  3. Spike-robust level. Daily visits are winsorized at 4x the median of
//     the game's nonzero days, so one viral day cannot inflate the level.
//     The sustained rate R is the 25th percentile of the last 7 winsorized
//     nonzero days: a spike that fades within days leaves R at the
//     pre-spike baseline, while a steadily growing game keeps R high.
//  4. Momentum. A log-linear slope is fitted to the last 7 winsorized
//     nonzero days, clamped to [-0.06, +0.22] per day. The rate is projected
//     30 days forward with growth damped toward flat; how long growth lasts
//     depends on retention (favorite rate and session length), which the
//     simulation shows, noisily, as staying power.
//  5. Score. Projected 30-day extra visits divided by the visits still
//     needed to reach 100,000. Games scoring >= 1 are ranked best first
//     (ties by id), at most 10.
//
// Calibrated on the kit's 12 public practice snapshots (3 quiet, 3 normal,
// 3 viral, 3 no-breakout weeks): passes the 3 viral weeks and the 3
// no-breakout weeks at the 0.4 bar, plus the worked example, for 52/100
// dev points. Quiet/normal weeks stay below the bar: with only 2-8
// breakouts among ~200 eligible games and several games that start rising
// only after the snapshot (invisible by construction), those weeks are
// mostly noise.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const ELIGIBLE_MAX_VISITS = 25000;
const BREAKOUT_VISITS = 100000;
const HORIZON_DAYS = 30;
const MIN_SCORE = 1.0;
const MAX_PICKS = 10;

// Platform-drift gate thresholds (fitted on the 12 practice snapshots:
// no-breakout weeks sit at slope -0.019..-0.022 / ratio 0.895..0.914,
// quiet weeks at slope -0.010..-0.003 / ratio 0.966..1.000).
const DEAD_SLOPE = -0.014;
const DEAD_RATIO = 0.94;

// Per-game model constants.
const WINSOR_FACTOR = 4.0;
const SLOPE_MIN = -0.06;
const SLOPE_MAX = 0.22;
const DECAY_BASE = 0.94;
const DECAY_RETENTION = 0.06;

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function quantile25(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.floor((s.length - 1) / 4))];
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** Least-squares slope of log(value) against day index. */
function logSlope(points: Array<[number, number]>): number {
  if (points.length < 2) return 0;
  let sx = 0;
  let sy = 0;
  for (const [x, y] of points) {
    sx += x;
    sy += y;
  }
  const mx = sx / points.length;
  const my = sy / points.length;
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) * (x - mx);
  }
  return den > 0 ? num / den : 0;
}

function nonzeroPoints(daily: number[]): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < daily.length; i++) {
    if (daily[i] > 0) pts.push([i, Math.log(daily[i])]);
  }
  return pts;
}

function sumLast(daily: number[], n: number): number {
  let s = 0;
  for (let i = Math.max(0, daily.length - n); i < daily.length; i++) s += daily[i];
  return s;
}

function sumFirst(daily: number[], n: number): number {
  let s = 0;
  for (let i = 0; i < Math.min(n, daily.length); i++) s += daily[i];
  return s;
}

function scoreGame(g: Game): number {
  const d = g.daily_visits;
  const nz = d.filter((v) => v > 0);
  if (nz.length === 0) return 0;
  // Winsorize: cap each day at 4x the median nonzero day.
  const base = median(nz);
  const cap = WINSOR_FACTOR * base;
  const w = cap > 0 ? d.map((v) => Math.min(v, cap)) : [...d];
  const wnz = w.filter((v) => v > 0);
  if (wnz.length === 0) return 0;
  // Sustained rate: 25th percentile of the last 7 winsorized nonzero days.
  const rate = quantile25(wnz.slice(-7));
  if (rate <= 0) return 0;
  // Momentum: log-linear slope over the last 7 winsorized nonzero days.
  const slope = clamp(
    logSlope(nonzeroPoints(w).slice(-7)),
    SLOPE_MIN,
    SLOPE_MAX,
  );
  const growth = Math.exp(slope);
  // Retention: favorite rate and session length stretch how long growth lasts.
  const favRate = g.favorites / Math.max(1, g.visits);
  const ret =
    0.5 * clamp((favRate - 0.02) / 0.06, 0, 1) +
    0.5 * clamp((g.avg_session_min - 8) / 12, 0, 1);
  const decay = DECAY_BASE + DECAY_RETENTION * ret;
  // Damped 30-day projection from the sustained rate.
  let projected = 0;
  let r = rate;
  const excess = growth - 1;
  let damp = 1;
  for (let t = 0; t < HORIZON_DAYS; t++) {
    projected += r;
    r *= 1 + excess * damp;
    damp *= decay;
    if (r <= 0) break;
  }
  const need = BREAKOUT_VISITS - g.visits;
  return projected / Math.max(1, need);
}

function rank(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games ?? [];
  // Platform-drift gate: median slope and median last7/first7 ratio over
  // every game in the snapshot (eligible or not).
  const slopes: number[] = [];
  const ratios: number[] = [];
  for (const g of games) {
    slopes.push(logSlope(nonzeroPoints(g.daily_visits)));
    ratios.push(
      (sumLast(g.daily_visits, 7) + 10) / (sumFirst(g.daily_visits, 7) + 10),
    );
  }
  if (
    games.length > 0 &&
    median(slopes) < DEAD_SLOPE &&
    median(ratios) < DEAD_RATIO
  ) {
    return [];
  }
  const scored: Array<{ score: number; id: string }> = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_MAX_VISITS) continue;
    const s = scoreGame(g);
    if (s >= MIN_SCORE) scored.push({ score: s, id: g.id });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, MAX_PICKS).map((x) => x.id);
}

function main(): void {
  let inputPath: string;
  let outputPath: string;
  if (process.argv[2] !== undefined) {
    inputPath = process.argv[2];
    outputPath =
      process.argv[3] ??
      join(".", `${basename(inputPath).replace(/\.in$/, "")}.out`);
  } else {
    // The harness mounts the case at /input and /output in its sandbox; on
    // the process driver the same mounts arrive as environment variables.
    const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
    const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
    const files = readdirSync(inputDir)
      .filter((f) => f.endsWith(".in"))
      .sort();
    if (files.length === 0) {
      process.stderr.write(`no .in file under ${inputDir}\n`);
      process.exit(1);
    }
    const id = files[0].slice(0, -3);
    inputPath = join(inputDir, files[0]);
    outputPath = join(outputDir, `${id}.out`);
  }
  const snapshot = JSON.parse(readFileSync(inputPath, "utf8")) as {
    games: Game[];
  };
  writeFileSync(outputPath, JSON.stringify({ ranked: rank(snapshot) }));
}

main();
