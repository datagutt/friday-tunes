import type { Database } from 'bun:sqlite';
import { Schema } from 'effect';
import {
  DEFAULT_RANK_PARAMS,
  MIN_SIGNAL_WEIGHT,
  type RankParams,
  SIGNAL_MODES,
} from '../search/theme';

const Stored = Schema.parseJson(
  Schema.Struct({
    weights: Schema.Record({ key: Schema.String, value: Schema.Number }),
    playsBoost: Schema.Number,
    likedBoost: Schema.Number,
    unplayed: Schema.Number,
  }),
);

// The weights ft learn saved, or the defaults. A signal added after the
// save keeps its default weight, and one removed since is ignored. Saves
// from before the floor existed can hold weights below it.
export const loadRankParams = (db: Database): RankParams => {
  const row = db
    .query<{ params: string }, []>(
      'select params from rank_params where id = 1',
    )
    .get();
  if (!row) return DEFAULT_RANK_PARAMS;
  const stored = Schema.decodeUnknownSync(Stored)(row.params);
  return {
    weights: Object.fromEntries(
      SIGNAL_MODES.map((mode) => [
        mode,
        Math.max(
          MIN_SIGNAL_WEIGHT,
          stored.weights[mode] ?? DEFAULT_RANK_PARAMS.weights[mode],
        ),
      ]),
    ) as RankParams['weights'],
    playsBoost: stored.playsBoost,
    likedBoost: stored.likedBoost,
    unplayed: stored.unplayed,
  };
};

export const saveRankParams = (
  db: Database,
  params: RankParams,
  themes: number,
) => {
  db.query(
    `insert or replace into rank_params (id, params, themes, trained_at)
     values (1, ?, ?, ?)`,
  ).run(Schema.encodeSync(Stored)(params), themes, Date.now());
};
