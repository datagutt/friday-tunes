import { expect, test } from 'bun:test';
import { openDatabase } from '../src/db/db';
import type { Row } from '../src/search/search';
import {
  artistGroups,
  type Candidate,
  DEFAULT_RANK_PARAMS,
  MIN_SIGNAL_WEIGHT,
  rankCandidates,
  type ThemeRow,
} from '../src/search/theme';
import { keepProbability, type Sample, trainTaste } from '../src/taste/model';
import { loadRankParams, saveRankParams } from '../src/taste/params';
import { SQLITE_LIB } from './helpers';

const unit = (values: number[]) => {
  const norm = Math.hypot(...values);
  return new Float32Array(values.map((v) => v / norm));
};

test('the taste model separates kept from passed songs along their embeddings', () => {
  // Kept songs lean toward the first axis, passed ones toward the second,
  // and all share a large common direction like real embeddings do.
  const samples: Sample[] = [
    ...[0.3, 0.35, 0.4].map((a) => ({
      x: unit([a, 0.05, 1]),
      kept: true,
      weight: 1,
    })),
    ...[0.3, 0.35, 0.4, 0.32, 0.38, 0.33].map((b) => ({
      x: unit([0.05, b, 1]),
      kept: false,
      weight: 1,
    })),
  ];
  const model = trainTaste(samples, 0.001);
  if (!model) throw new Error('no model');
  expect(keepProbability(model, unit([0.35, 0.05, 1]))).toBeGreaterThan(0.6);
  expect(keepProbability(model, unit([0.05, 0.35, 1]))).toBeLessThan(0.4);
  expect(
    trainTaste(
      samples.filter((s) => s.kept),
      0.001,
    ),
  ).toBeUndefined();
});

test('taste moves a candidate within its strength', () => {
  const candidate = (id: number, rank: number): Candidate => ({
    row: { id, title: `Song ${id}`, plays: 1, sources: [] } as unknown as Row,
    songKey: `song ${id}`,
    hits: [{ mode: 'vibe', group: 'vibe', rank }],
    signals: ['vibe'],
  });
  const candidates = [candidate(1, 0), candidate(2, 1)];
  const order = (scores: Map<number, number>, strength: number) =>
    rankCandidates(
      candidates,
      DEFAULT_RANK_PARAMS,
      { scores, strength },
      10,
    ).map((r) => r.id);
  const preferSecond = new Map([
    [1, 0.1],
    [2, 0.9],
  ]);
  expect(
    rankCandidates(candidates, DEFAULT_RANK_PARAMS, undefined, 10).map(
      (r) => r.id,
    ),
  ).toEqual([1, 2]);
  expect(order(preferSecond, 0.3)).toEqual([2, 1]);
  // A weak taste cannot overturn a clear difference in fit.
  expect(
    rankCandidates(
      [candidate(1, 0), candidate(2, 150)],
      DEFAULT_RANK_PARAMS,
      { scores: preferSecond, strength: 0.1 },
      10,
    ).map((r) => r.id),
  ).toEqual([1, 2]);
});

test('a version Spotify lacks gives its place to one that may be there', () => {
  const candidate = (
    id: number,
    rank: number,
    on_spotify: boolean | null,
  ): Candidate => ({
    row: {
      id,
      title: 'Song',
      plays: 1,
      sources: [],
      on_spotify,
    } as unknown as Row,
    songKey: 'song',
    hits: [{ mode: 'vibe', group: 'vibe', rank }],
    signals: ['vibe'],
  });
  const [row] = rankCandidates(
    [candidate(1, 0, false), candidate(2, 5, null), candidate(3, 9, true)],
    DEFAULT_RANK_PARAMS,
    undefined,
    10,
  );
  expect(row?.id).toBe(2);
  expect(row?.versions?.map((v) => v.id)).toEqual([1, 3]);
  expect(row?.score).toBe(
    rankCandidates(
      [candidate(1, 0, false)],
      DEFAULT_RANK_PARAMS,
      undefined,
      10,
    )[0]?.score,
  );
});

test('artist groups name artists with several matching songs', () => {
  const row = (id: number, primary_artist: string, plays: number) =>
    ({ id, title: `Song ${id}`, primary_artist, plays }) as unknown as ThemeRow;
  const groups = artistGroups([
    row(1, 'Sufjan Stevens', 9),
    row(2, 'Tyler, The Creator', 7),
    row(3, 'Sufjan Stevens', 5),
    row(4, 'Tyler, The Creator', 1),
    row(5, 'Kate Bush', 19),
    row(6, 'Sufjan Stevens', 3),
  ]);
  expect(groups.map((g) => [g.artist, g.rows.length, g.plays])).toEqual([
    ['Sufjan Stevens', 3, 17],
    ['Tyler, The Creator', 2, 8],
  ]);
});

test('saved ranking weights load back, with defaults for unknown signals', () => {
  const db = openDatabase(':memory:', SQLITE_LIB);
  expect(loadRankParams(db)).toEqual(DEFAULT_RANK_PARAMS);
  const learned = {
    ...DEFAULT_RANK_PARAMS,
    weights: { ...DEFAULT_RANK_PARAMS.weights, title: 2, lyrics: 0.5 },
    playsBoost: 0.16,
  };
  saveRankParams(db, learned, 8);
  expect(loadRankParams(db)).toEqual(learned);

  // A save from before the floor can switch a signal off; it loads at the
  // floor instead.
  saveRankParams(
    db,
    { ...learned, weights: { ...learned.weights, about: 0 } },
    8,
  );
  expect(loadRankParams(db).weights.about).toBe(MIN_SIGNAL_WEIGHT);
  saveRankParams(db, learned, 8);

  // Weights saved before a signal existed: it keeps its default.
  const { tag: _, ...older } = learned.weights;
  db.query('update rank_params set params = ?').run(
    JSON.stringify({ ...learned, weights: { ...older, gone: 3 } }),
  );
  expect(loadRankParams(db).weights).toEqual({
    ...learned.weights,
    tag: DEFAULT_RANK_PARAMS.weights.tag,
  });
});
