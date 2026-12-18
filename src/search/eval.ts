import type { Database } from 'bun:sqlite';
import { Effect } from 'effect';
import { loadRankParams } from '../taste/params';
import { loadThemes, type RecordedTheme, replayable } from '../taste/themes';
import {
  type Candidate,
  collectCandidates,
  rankCandidates,
  type ThemeRow,
  themeVectors,
} from './theme';

// Recorded themes are answer keys: the search runs again with the theme's
// arguments, and the songs the user kept should rank high. Recall is
// reported at these cut-offs. The search runs deeper than the largest so a
// miss can show how far off it was.
export const CUTOFFS = [20, 50] as const;
export const DEPTH = 200;

export interface ThemeScore {
  readonly theme: string;
  readonly kept: number;
  readonly found: Readonly<Record<number, number>>;
  /**
   * Mean of 1 / log2(rank + 1) over kept songs, 0 for a miss. Unlike
   * recall it moves when a song climbs from rank 40 to 10, which makes it
   * the quantity ft learn tunes against.
   */
  readonly gain: number;
  readonly misses: ReadonlyArray<{ id: number; rank?: number }>;
}

export const scoreRanking = (
  theme: string,
  kept: ReadonlyArray<number>,
  rows: ReadonlyArray<ThemeRow>,
): ThemeScore => {
  // A cover or version grouped under a row counts as found at its rank.
  const rank = new Map(
    rows.flatMap((row, i) =>
      [row, ...(row.versions ?? [])].map((r) => [r.id, i + 1] as const),
    ),
  );
  const ranks = kept.map((id) => ({ id, rank: rank.get(id) }));
  const found = Object.fromEntries(
    CUTOFFS.map((k) => [
      k,
      ranks.filter((t) => t.rank !== undefined && t.rank <= k).length,
    ]),
  );
  const gain = kept.length
    ? ranks.reduce((s, t) => s + (t.rank ? 1 / Math.log2(t.rank + 1) : 0), 0) /
      kept.length
    : 0;
  const largest = CUTOFFS[CUTOFFS.length - 1] ?? 0;
  return {
    theme,
    kept: kept.length,
    found,
    gain,
    misses: ranks.filter((t) => t.rank === undefined || t.rank > largest),
  };
};

// Every theme counts the same, however many songs its playlist had.
export const meanScores = (scores: ReadonlyArray<ThemeScore>) => {
  const scored = scores.filter((s) => s.kept > 0);
  const mean = (f: (s: ThemeScore) => number) =>
    scored.length
      ? scored.reduce((sum, s) => sum + f(s), 0) / scored.length
      : 0;
  return {
    recall: Object.fromEntries(
      CUTOFFS.map((k) => [k, mean((s) => (s.found[k] ?? 0) / s.kept)]),
    ) as Record<number, number>,
    gain: mean((s) => s.gain),
  };
};

const pct = (n: number) => `${Math.round(n * 100)}%`.padStart(4);

export const formatMeans = (scores: ReadonlyArray<ThemeScore>) => {
  const { recall, gain } = meanScores(scores);
  return `${CUTOFFS.map((k) => `@${k} ${pct(recall[k] ?? 0)}`).join('  ')}  gain ${gain.toFixed(3)}`;
};

export const formatReport = (
  scores: ReadonlyArray<ThemeScore>,
  label: (id: number) => string,
) =>
  [
    ...scores.flatMap((s) => [
      `${CUTOFFS.map((k) => `@${k} ${pct(s.kept ? (s.found[k] ?? 0) / s.kept : 0)}`).join('  ')}  ${s.theme} (${s.kept} kept)`,
      ...s.misses.map(
        (m) =>
          `      missed ${label(m.id)} ${m.rank ? `(rank ${m.rank})` : `(not in top ${DEPTH})`}`,
      ),
    ]),
    '',
    `mean over ${scores.length} themes: ${formatMeans(scores)}`,
  ].join('\n');

export const trackLabel = (db: Database) => {
  const query = db.query<{ label: string }, [number]>(
    `select t.title || ' - ' || coalesce((select group_concat(name, ', ') from (
       select a.name from track_artists ta join artists a on a.id = ta.artist_id
       where ta.track_id = t.id order by ta.position)), '') as label
     from tracks t where t.id = ?`,
  );
  return (id: number) => query.get(id)?.label ?? `#${id}`;
};

export const replayTheme = (db: Database, theme: RecordedTheme) =>
  Effect.map(
    themeVectors(theme.query.vibe, theme.query.sound, theme.query.avoid),
    (vectors): Candidate[] =>
      collectCandidates(db, {
        ...theme.query,
        ...vectors,
        minPlays: 0,
        limit: DEPTH,
        asOf: theme.createdAt,
      }),
  );

export const replayableThemes = (db: Database) =>
  loadThemes(db).filter((t) => replayable(t.query) && t.kept.length > 0);

// The taste model is left out: it was trained on these same themes, so it
// would score them better than it scores a new one. ft learn reports its
// effect on themes it did not see.
export const runEval = (db: Database) =>
  Effect.forEach(replayableThemes(db), (theme) =>
    Effect.map(replayTheme(db, theme), (candidates) =>
      scoreRanking(
        theme.name,
        theme.kept,
        rankCandidates(candidates, loadRankParams(db), undefined, DEPTH),
      ),
    ),
  );
