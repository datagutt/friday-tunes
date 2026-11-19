import type { Database } from 'bun:sqlite';
import { dot, embeddingReader } from '../embed/vectors';

// A linear score over track embeddings: which songs the user keeps for a
// theme and which they pass over. It knows nothing about the theme, so it
// only reorders candidates the theme search found.
export interface TasteModel {
  readonly weights: Float32Array;
  readonly bias: number;
}

export interface Taste {
  /** Probability that the user keeps a track, by track ID. */
  readonly scores: ReadonlyMap<number, number>;
  /**
   * How far the taste moves a theme score: a sure keep multiplies it by
   * 1 + strength, a sure pass by 1 - strength.
   */
  readonly strength: number;
}

export const tasteFactor = (taste: Taste | undefined, trackId: number) => {
  const p = taste?.scores.get(trackId);
  return taste && p !== undefined ? 1 + taste.strength * (2 * p - 1) : 1;
};

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export const keepProbability = (model: TasteModel, embedding: Float32Array) =>
  sigmoid(dot(model.weights, embedding) + model.bias);

// Tracks without an embedding get no score and stay where the theme
// search put them.
export const scoreTracks = (
  db: Database,
  model: TasteModel,
  trackIds: Iterable<number>,
) => {
  const read = embeddingReader(db, 'vec_tracks');
  const scores = new Map<number, number>();
  for (const id of trackIds) {
    const embedding = read(id);
    if (embedding) scores.set(id, keepProbability(model, embedding));
  }
  return scores;
};

export const loadTasteModel = (db: Database) => {
  const row = db
    .query<{ weights: Uint8Array; bias: number; strength: number }, []>(
      'select weights, bias, strength from taste_model where id = 1',
    )
    .get();
  if (!row) return undefined;
  const { weights: blob, bias, strength } = row;
  const weights = new Float32Array(
    blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
  );
  return { model: { weights, bias }, strength };
};

export const saveTasteModel = (
  db: Database,
  model: TasteModel,
  strength: number,
  themes: number,
) => {
  db.query(
    `insert or replace into taste_model (id, weights, bias, strength, themes, trained_at)
     values (1, ?, ?, ?, ?, ?)`,
  ).run(
    new Uint8Array(model.weights.buffer),
    model.bias,
    strength,
    themes,
    Date.now(),
  );
};

export const clearTasteModel = (db: Database) => {
  db.run('delete from taste_model');
};

export interface Sample {
  readonly x: Float32Array;
  readonly kept: boolean;
  readonly weight: number;
}

// Plain gradient descent on L2-regularized logistic loss. Embeddings are
// centered first: they share a large common direction, and without
// centering the descent spends its steps on it. The weights of both classes
// are scaled to the same total, so a theme with many passed-over songs does
// not teach the model that everything is a pass.
const ITERATIONS = 400;
const LEARNING_RATE = 4;

export const trainTaste = (
  samples: ReadonlyArray<Sample>,
  lambda: number,
): TasteModel | undefined => {
  const first = samples[0];
  const keptTotal = samples.reduce((s, x) => s + (x.kept ? x.weight : 0), 0);
  const passTotal = samples.reduce((s, x) => s + (x.kept ? 0 : x.weight), 0);
  if (!first || keptTotal === 0 || passTotal === 0) return undefined;
  const dims = first.x.length;
  const weightOf = (s: Sample) =>
    s.kept ? s.weight / (2 * keptTotal) : s.weight / (2 * passTotal);

  const mean = new Float64Array(dims);
  for (const s of samples) {
    const w = weightOf(s);
    for (let i = 0; i < dims; i++) mean[i] = (mean[i] ?? 0) + w * (s.x[i] ?? 0);
  }
  const xs = samples.map((s) => {
    const x = new Float64Array(dims);
    for (let i = 0; i < dims; i++) x[i] = (s.x[i] ?? 0) - (mean[i] ?? 0);
    return x;
  });

  const w = new Float64Array(dims);
  let b = 0;
  const grad = new Float64Array(dims);
  for (let it = 0; it < ITERATIONS; it++) {
    for (let i = 0; i < dims; i++) grad[i] = lambda * (w[i] ?? 0);
    let gradB = 0;
    samples.forEach((s, n) => {
      const x = xs[n] as Float64Array;
      const error = weightOf(s) * (sigmoid(dot(w, x) + b) - (s.kept ? 1 : 0));
      for (let i = 0; i < dims; i++)
        grad[i] = (grad[i] ?? 0) + error * (x[i] ?? 0);
      gradB += error;
    });
    for (let i = 0; i < dims; i++)
      w[i] = (w[i] ?? 0) - LEARNING_RATE * (grad[i] ?? 0);
    b -= LEARNING_RATE * gradB;
  }
  // Fold the centering into the bias so scoring takes raw embeddings.
  return { weights: new Float32Array(w), bias: b - dot(w, mean) };
};
