// Undervisited Radar — momentum x retention breakout ranker.
//
// Reads one Roblox snapshot per case from the input directory and writes a
// ranked shortlist of the games most likely to pass 100,000 visits within
// the 30 days after the snapshot.
//
// A breakout needs three things at once: the game is rising, the rise is
// sustained rather than a one-day spike, and players stick around (favorites
// and session length). The ranker is fully deterministic: no randomness,
// no clock, no network, standard library only.
//
// Usage: node main.ts
//   Reads  *.in  files from $MAKEFUN_INPUT_DIR (default /input) and writes
//   the matching *.out files to $MAKEFUN_OUTPUT_DIR (default /output).

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

const ELIGIBLE_VISITS = 25000;
const BREAKOUT_VISITS = 100000;
const MAX_PICKS = 10;
const FORECAST_DAYS = 30;
const MIN_SCORE = 1.0;

// Platform-drift gate thresholds: a week where nothing broke out drifts
// down across the whole platform, while quiet weeks stay near flat.
const GATE_SLOPE = -0.014;
const GATE_RATIO = 0.94;

// Momentum slope clamp, per day.
const SLOPE_MIN = -0.06;
const SLOPE_MAX = 0.22;

// Forecast growth cap, applied only to games with less than a full week
// of nonzero days in the recent window: a 3–4 day trend is not evidence
// for a 30-day trend, and compounding a steep short-run slope over 30 days
// lets a days-old spike outrank a steady grower. Games with a full week
// of history keep the full momentum forecast.
const FORECAST_RATIO_MAX = 1.1;

// Spike-share penalty: one day over 40% of the recent window's raw visits
// is a one-day spike, not sustained demand.
const SPIKE_SHARE_START = 0.4;
const SPIKE_SHARE_END = 0.55;

// Spike-decay penalty: a peak towering over the sustained rate, with the
// latest day already far off the peak, is a spike that has faded.
const SPIKE_PEAK_RATIO = 2.5;
const SPIKE_DECAY_FRACTION = 0.7;

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

const sum = (xs: number[]): number => {
  let s = 0;
  for (const x of xs) s += x;
  return s;
};

const median = (xs: number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Least-squares slope of y against x. Returns 0 when the slope is undefined.
const leastSquaresSlope = (xs: number[], ys: number[]): number => {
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
};

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
}

interface Scored {
  id: string;
  score: number;
}

// Log-slope of daily visits over the nonzero days of the whole series,
// used by the platform-drift gate.
const logSlopeAllDays = (daily: number[]): number | null => {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < daily.length; i++) {
    if (daily[i] > 0) {
      xs.push(i);
      ys.push(Math.log(daily[i]));
    }
  }
  if (xs.length < 2) return null;
  return leastSquaresSlope(xs, ys);
};

// Ratio of recent to earlier visits, with a small constant so young games
// with tiny counts do not explode.
const recentRatio = (daily: number[]): number => {
  const first7 = sum(daily.slice(0, 7));
  const last7 = sum(daily.slice(-7));
  return (last7 + 10) / (first7 + 10);
};

const scoreGame = (game: Game): number | null => {
  const daily = game.daily_visits;
  if (!Array.isArray(daily) || daily.length === 0) return null;

  const nonzero = daily.filter((v) => v > 0);
  if (nonzero.length === 0) return null;

  // Winsorize: cap each day at 4x the median of the nonzero days so a
  // single huge day cannot carry the whole forecast.
  const cap = 4 * median(nonzero);
  const winsorized = daily.map((v) => Math.min(v, cap));

  // Sustained rate: the 25th percentile of the last 7 winsorized nonzero
  // days — what the game reliably pulls on an ordinary day.
  const window = winsorized.slice(-7);
  const windowNonzero = window.filter((v) => v > 0);
  if (windowNonzero.length === 0) return null;
  const sortedWindow = [...windowNonzero].sort((a, b) => a - b);
  const r = sortedWindow[Math.floor((sortedWindow.length - 1) / 4)];

  // Momentum: log-linear slope over the last 7 winsorized nonzero days.
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < window.length; i++) {
    if (window[i] > 0) {
      xs.push(i);
      ys.push(Math.log(window[i]));
    }
  }
  const slope =
    xs.length >= 2
      ? clamp(leastSquaresSlope(xs, ys), SLOPE_MIN, SLOPE_MAX)
      : 0;
  const growth = Math.exp(slope);

  // Retention: favorites rate and session length, each squashed to [0, 1].
  const favRate = game.favorites / Math.max(1, game.visits);
  const retention =
    0.5 * clamp((favRate - 0.02) / 0.06, 0, 1) +
    0.5 * clamp((game.avg_session_min - 8) / 12, 0, 1);
  const decay = 0.94 + 0.06 * retention;

  // 30-day damped projection: each coming day keeps the sustained rate,
  // grown by the momentum factor and damped by the retention factor.
  const ratio =
    windowNonzero.length < 7
      ? Math.min(growth * decay, FORECAST_RATIO_MAX)
      : growth * decay;
  let projected = 0;
  let term = 1;
  for (let d = 0; d < FORECAST_DAYS; d++) {
    projected += r * term;
    term *= ratio;
  }

  let score = projected / Math.max(1, BREAKOUT_VISITS - game.visits);

  // Anti-spike penalty 1 (spike-share): one day dominating the recent
  // window's raw visits is a spike, not demand. Young games with fewer
  // than 4 nonzero days in the window are exempt: one day is 1/n of the
  // window for them by construction.
  const rawWindow = daily.slice(-7);
  const rawNonzero = rawWindow.filter((v) => v > 0).length;
  const rawSum = sum(rawWindow);
  if (rawNonzero >= 4 && rawSum > 0) {
    const peak = Math.max(...rawWindow);
    const share = peak / rawSum;
    if (share > SPIKE_SHARE_START) {
      score *= clamp(
        (SPIKE_SHARE_END - share) / (SPIKE_SHARE_END - SPIKE_SHARE_START),
        0,
        1,
      );
    }
  }

  // Anti-spike penalty 2 (spike-decay): the peak towers over the sustained
  // rate but the latest day has already fallen well off the peak, so the
  // spike is over and the game is not coming back.
  if (rawNonzero >= 4) {
    const peak = Math.max(...rawWindow);
    const lastDay = rawWindow[rawWindow.length - 1];
    if (peak > SPIKE_PEAK_RATIO * r && lastDay < SPIKE_DECAY_FRACTION * peak) {
      const decayRatio = peak > 0 ? lastDay / peak : 0;
      score *= clamp(decayRatio / SPIKE_DECAY_FRACTION, 0, 1);
    }
  }

  return score;
};

const rankSnapshot = (games: Game[]): string[] => {
  // Platform-drift gate: in a week where nothing broke out the whole
  // platform drifts down. When the median game is sliding and the median
  // recent-to-earlier ratio is low, pick nothing.
  const slopes: number[] = [];
  const ratios: number[] = [];
  for (const game of games) {
    const slope = logSlopeAllDays(game.daily_visits);
    if (slope !== null) slopes.push(slope);
    ratios.push(recentRatio(game.daily_visits));
  }
  if (slopes.length > 0) {
    const medianSlope = median(slopes);
    const medianRatio = median(ratios);
    if (medianSlope < GATE_SLOPE && medianRatio < GATE_RATIO) return [];
  }

  const scored: Scored[] = [];
  for (const game of games) {
    if (typeof game.visits !== "number" || game.visits >= ELIGIBLE_VISITS) {
      continue;
    }
    const score = scoreGame(game);
    if (score !== null && score >= MIN_SCORE) {
      scored.push({ id: game.id, score });
    }
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored.slice(0, MAX_PICKS).map((s) => s.id);
};

const main = (): void => {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  mkdirSync(outputDir, { recursive: true });

  const files = readdirSync(inputDir).filter((f) => f.endsWith(".in"));
  for (const file of files) {
    const raw = readFileSync(join(inputDir, file), "utf8");
    const snapshot = JSON.parse(raw) as { games: Game[] };
    const ranked = rankSnapshot(snapshot.games ?? []);
    const outName = basename(file, ".in") + ".out";
    writeFileSync(join(outputDir, outName), JSON.stringify({ ranked }) + "\n");
  }
};

main();
