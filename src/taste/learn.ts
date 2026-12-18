import type { Database } from 'bun:sqlite';
import { Effect } from 'effect';
import { embeddingReader } from '../embed/vectors';
import {
  DEPTH,
  formatMeans,
  meanScores,
  replayTheme,
  scoreRanking,
  type ThemeScore,
} from '../search/eval';
import {
  type Candidate,
  MIN_SIGNAL_WEIGHT,
  type RankParams,
  rankCandidates,
  SIGNAL_MODES,
} from '../search/theme';
import {
  clearTasteModel,
  keepProbability,
  type Sample,
  saveTasteModel,
  type Taste,
  type TasteModel,
  trainTaste,
} from './model';
import { loadRankParams, saveRankParams } from './params';
import { loadThemes, replayable } from './themes';

// Every learned change is judged the same way: fit on all recorded themes
// but one, score the theme left out, and repeat for each. Only a change
// that beats the current ranking on themes it did not see is saved. With
// a handful of themes, anything less overfits.

const MIN_THEMES = 3;
// Gains closer than this count as a tie, so noise does not move a value.
const MIN_GAIN = 1e-4;

interface Case {
  readonly name: string;
  readonly kept: ReadonlyArray<number>;
  readonly dropped: ReadonlyArray<number>;
  /** Empty when the theme has no search arguments to replay. */
  readonly candidates: ReadonlyArray<Candidate>;
}

const isReplayed = (c: Case) => c.candidates.length > 0;

const scoreCase = (c: Case, params: RankParams, taste?: Taste): ThemeScore =>
  scoreRanking(
    c.name,
    c.kept,
    rankCandidates(c.candidates, params, taste, DEPTH),
  );

const meanGain = (scores: ReadonlyArray<ThemeScore>) => meanScores(scores).gain;

interface Knob {
  readonly name: string;
  readonly grid: ReadonlyArray<number>;
  readonly get: (p: RankParams) => number;
  readonly set: (p: RankParams, value: number) => RankParams;
}

// Each grid holds the current value, so the search can always stay put.
// Only the ratios between signal weights matter.
const WEIGHT_GRID = [MIN_SIGNAL_WEIGHT, 1, 1.5, 2, 3, 4];
const KNOBS: ReadonlyArray<Knob> = [
  ...SIGNAL_MODES.map(
    (mode): Knob => ({
      name: `weights.${mode}`,
      grid: WEIGHT_GRID,
      get: (p) => p.weights[mode],
      set: (p, value) => ({ ...p, weights: { ...p.weights, [mode]: value } }),
    }),
  ),
  {
    name: 'playsBoost',
    grid: [0, 0.04, 0.08, 0.12, 0.16, 0.24],
    get: (p) => p.playsBoost,
    set: (p, playsBoost) => ({ ...p, playsBoost }),
  },
  {
    name: 'likedBoost',
    grid: [0, 0.05, 0.1, 0.2, 0.3],
    get: (p) => p.likedBoost,
    set: (p, likedBoost) => ({ ...p, likedBoost }),
  },
  {
    name: 'unplayed',
    grid: [0.6, 0.7, 0.8, 0.9, 1],
    get: (p) => p.unplayed,
    set: (p, unplayed) => ({ ...p, unplayed }),
  },
];
const MAX_PASSES = 5;

// Coordinate search from the current values. A move must raise the mean
// gain, so a weight no theme says anything about (a signal none of them
// used) keeps its value.
const fitParams = (cases: ReadonlyArray<Case>, start: RankParams) => {
  const gainOf = (params: RankParams) =>
    meanGain(cases.map((c) => scoreCase(c, params)));
  let best = start;
  let bestGain = gainOf(best);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let moved = false;
    for (const knob of KNOBS) {
      for (const value of knob.grid) {
        if (value === knob.get(best)) continue;
        const params = knob.set(best, value);
        const gain = gainOf(params);
        if (gain > bestGain + MIN_GAIN) {
          best = params;
          bestGain = gain;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  return best;
};

const describeChanges = (from: RankParams, to: RankParams) => {
  const changes = KNOBS.filter((k) => k.get(from) !== k.get(to)).map(
    (k) => `  ${k.name}: ${k.get(from)} -> ${k.get(to)}`,
  );
  return changes.length ? changes : ['  no change'];
};

type Embeddings = (trackId: number) => Float32Array | undefined;

const cachedEmbeddings = (db: Database): Embeddings => {
  const read = embeddingReader(db, 'vec_tracks');
  const cache = new Map<number, Float32Array | undefined>();
  return (id) => {
    if (!cache.has(id)) cache.set(id, read(id)?.slice());
    return cache.get(id);
  };
};

// Kept songs are the positives. The negatives are the songs the user
// turned down, which count double, and the songs the current ranking put
// in a theme's top 100 that nobody picked. Both sets come from the same
// theme, so what the model learns is what makes the user pick one fitting
// song over another, not what the themes were about.
const PASSED = 100;
const DROPPED_WEIGHT = 2;

const samplesFor = (
  c: Case,
  embeddings: Embeddings,
  params: RankParams,
): Sample[] => {
  const judged = new Set([...c.kept, ...c.dropped]);
  const passed = rankCandidates(c.candidates, params, undefined, PASSED)
    .map((row) => row.id)
    .filter((id) => !judged.has(id));
  return [
    ...c.kept.map((id) => ({ id, kept: true, weight: 1 })),
    ...c.dropped.map((id) => ({ id, kept: false, weight: DROPPED_WEIGHT })),
    ...passed.map((id) => ({ id, kept: false, weight: 1 })),
  ].flatMap(({ id, ...label }) => {
    const x = embeddings(id);
    return x ? [{ x, ...label }] : [];
  });
};

const scoresFor = (model: TasteModel, c: Case, embeddings: Embeddings) => {
  const scores = new Map<number, number>();
  for (const { row } of c.candidates) {
    const x = embeddings(row.id);
    if (x) scores.set(row.id, keepProbability(model, x));
  }
  return scores;
};

const LAMBDAS = [0.001, 0.01, 0.1];
const STRENGTHS = [0.1, 0.2, 0.3, 0.5];

interface TasteFit {
  readonly model: TasteModel;
  readonly strength: number;
}

// Picks the regularization and strength by leaving out one theme at a time
// among `cases`, then trains on all of them. Undefined when no strength
// beats ranking without the model.
const fitTaste = (
  cases: ReadonlyArray<Case>,
  samples: ReadonlyMap<Case, ReadonlyArray<Sample>>,
  embeddings: Embeddings,
  params: RankParams,
): TasteFit | undefined => {
  const replayed = cases.filter(isReplayed);
  if (replayed.length < 2) return undefined;
  const train = (exclude: Case | undefined, lambda: number) =>
    trainTaste(
      cases.filter((c) => c !== exclude).flatMap((c) => samples.get(c) ?? []),
      lambda,
    );
  let best = {
    gain: meanGain(replayed.map((c) => scoreCase(c, params))),
    lambda: 0,
    strength: 0,
  };
  for (const lambda of LAMBDAS) {
    const held = replayed.map((c) => {
      const model = train(c, lambda);
      return { c, scores: model && scoresFor(model, c, embeddings) };
    });
    for (const strength of STRENGTHS) {
      const gain = meanGain(
        held.map(({ c, scores }) =>
          scoreCase(c, params, scores && { scores, strength }),
        ),
      );
      if (gain > best.gain + MIN_GAIN) best = { gain, lambda, strength };
    }
  }
  if (best.strength === 0) return undefined;
  const model = train(undefined, best.lambda);
  return model && { model, strength: best.strength };
};

// Which genres the model favors among the songs the user has played: each
// artist tag's share of the 300 songs it scores highest, against its share
// of all played songs. A model that only learned "more indie rock" shows
// one tag far ahead of the rest.
const LEAN_TOP = 300;
const LEAN_MIN_SONGS = 30;

const tasteLean = (db: Database, model: TasteModel) => {
  const embeddings = embeddingReader(db, 'vec_tracks');
  const played = db
    .query<{ id: number; tag: string | null }, []>(
      `select t.id, (select g.tag from track_artists ta cross join tags g
           on g.entity = 'artist' and g.entity_id = ta.artist_id
         where ta.track_id = t.id and ta.position = 0
         order by g.weight desc limit 1) as tag
       from tracks t
       where exists (select 1 from scrobbles sc where sc.track_id = t.id)`,
    )
    .all()
    .flatMap(({ id, tag }) => {
      const x = embeddings(id);
      return x && tag ? [{ tag, p: keepProbability(model, x) }] : [];
    });
  const top = [...played].sort((a, b) => b.p - a.p).slice(0, LEAN_TOP);
  const count = (rows: ReadonlyArray<{ tag: string }>) => {
    const counts = new Map<string, number>();
    for (const { tag } of rows) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return counts;
  };
  const all = count(played);
  const inTop = count(top);
  const ratios = [...all]
    .filter(([, n]) => n >= LEAN_MIN_SONGS)
    .map(([tag, n]) => ({
      tag,
      ratio: (inTop.get(tag) ?? 0) / top.length / (n / played.length),
    }))
    .sort((a, b) => b.ratio - a.ratio);
  const show = (rows: typeof ratios) =>
    rows.map((r) => `${r.tag} ${r.ratio.toFixed(1)}x`).join(', ');
  return [
    `Genre check over ${played.length} played songs (top artist tag, share of the model's top ${LEAN_TOP} against share of all):`,
    `  most favored: ${show(ratios.slice(0, 5))}`,
    `  least favored: ${show(ratios.slice(-5).reverse())}`,
  ];
};

export const learn = (db: Database) =>
  Effect.gen(function* () {
    const themes = loadThemes(db).filter((t) => t.kept.length > 0);
    const cases: Case[] = yield* Effect.forEach(themes, (theme) =>
      replayable(theme.query)
        ? Effect.map(replayTheme(db, theme), (candidates) => ({
            ...theme,
            candidates,
          }))
        : Effect.succeed({ ...theme, candidates: [] }),
    );
    const replayed = cases.filter(isReplayed);
    if (replayed.length < MIN_THEMES)
      return `ft learn needs at least ${MIN_THEMES} recorded themes with search arguments. It has ${replayed.length}.`;

    const others = (c: Case, pool: ReadonlyArray<Case>) =>
      pool.filter((o) => o !== c);
    const inUse = loadRankParams(db);
    const current = replayed.map((c) => scoreCase(c, inUse));
    const learned = replayed.map((c) =>
      scoreCase(c, fitParams(others(c, replayed), inUse)),
    );
    const better = meanGain(learned) > meanGain(current) + MIN_GAIN;
    const params = better ? fitParams(replayed, inUse) : inUse;
    if (better) saveRankParams(db, params, replayed.length);
    const lines = [
      `${cases.length} recorded themes, ${replayed.length} with search arguments to replay.`,
      '',
      'Ranking weights, each theme scored with weights fitted on the others:',
      `  current  ${formatMeans(current)}`,
      `  learned  ${formatMeans(learned)}`,
      ...(better
        ? [
            'Saved weights fitted on all themes. ft theme uses them from now on:',
            ...describeChanges(inUse, params),
          ]
        : ['Kept the current weights: learned ones did no better.']),
    ];

    const embeddings = cachedEmbeddings(db);
    const samples = new Map(
      cases.map((c) => [c, samplesFor(c, embeddings, params)]),
    );
    const withoutTaste = better
      ? replayed.map((c) => scoreCase(c, params))
      : current;
    const withTaste = replayed.map((c) => {
      const fit = fitTaste(others(c, cases), samples, embeddings, params);
      return scoreCase(
        c,
        params,
        fit && {
          scores: scoresFor(fit.model, c, embeddings),
          strength: fit.strength,
        },
      );
    });
    lines.push(
      '',
      'Taste model, each theme scored with a model trained on the others:',
      `  without  ${formatMeans(withoutTaste)}`,
      `  with     ${formatMeans(withTaste)}`,
    );
    const fit =
      meanGain(withTaste) > meanGain(withoutTaste) + MIN_GAIN
        ? fitTaste(cases, samples, embeddings, params)
        : undefined;
    if (fit) {
      saveTasteModel(db, fit.model, fit.strength, cases.length);
      lines.push(
        `Saved the taste model with strength ${fit.strength}. ft theme uses it from now on.`,
        ...tasteLean(db, fit.model),
      );
    } else {
      clearTasteModel(db);
      lines.push(
        'No taste model saved: it did no better. ft theme ranks without one.',
      );
    }
    return lines.join('\n');
  });
