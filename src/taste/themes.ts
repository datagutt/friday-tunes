import type { Database } from 'bun:sqlite';
import { Schema } from 'effect';
import { SOURCE_FILTERS } from '../search/search';
import { VOCALS } from '../voices/voices';

const strings = Schema.optionalWith(Schema.Array(Schema.String), {
  default: () => [],
});

// The `ft theme` arguments that found a theme's songs, so ft eval and
// ft learn can run the same search again.
export const ThemeQuery = Schema.Struct({
  vibe: Schema.optional(Schema.String),
  sound: Schema.optional(Schema.String),
  avoid: strings,
  words: strings,
  tags: strings,
  excludeTags: strings,
  // Songs coworkers already posted to the theme's thread. Searches leave
  // them and their other versions out; they were never turned down.
  posted: Schema.optionalWith(Schema.Array(Schema.Number), {
    default: () => [],
  }),
  vocals: Schema.optional(Schema.Literal(...VOCALS)),
  clean: Schema.optionalWith(Schema.Boolean, { default: () => false }),
  source: Schema.optionalWith(Schema.Literal(...SOURCE_FILTERS), {
    default: () => 'any' as const,
  }),
});
export type ThemeQuery = typeof ThemeQuery.Type;

const QueryJson = Schema.parseJson(ThemeQuery);

/** Whether the query runs any search, so the theme can be replayed. */
export const replayable = (query: ThemeQuery) =>
  Boolean(query.vibe || query.sound || query.words.length || query.tags.length);

export interface RecordedTheme {
  readonly id: number;
  readonly name: string;
  readonly query: ThemeQuery;
  readonly kept: ReadonlyArray<number>;
  readonly dropped: ReadonlyArray<number>;
  /** When the theme was recorded, in ms. */
  readonly createdAt: number;
}

export const unknownTracks = (db: Database, ids: ReadonlyArray<number>) => {
  const exists = db.query<{ id: number }, [number]>(
    'select id from tracks where id = ?',
  );
  return [...new Set(ids)].filter((id) => !exists.get(id));
};

// Every proposed track the user did not keep counts as dropped. Kept
// tracks need not be in the proposal: the user may ask for a song.
export const recordTheme = (
  db: Database,
  theme: {
    readonly name: string;
    readonly description?: string;
    readonly playlistId?: string;
    readonly query: ThemeQuery;
    readonly kept: ReadonlyArray<number>;
    readonly proposed: ReadonlyArray<number>;
  },
) =>
  db.transaction(() => {
    const { id } = db
      .query<{ id: number }, [string, string, string | null, string, number]>(
        `insert into themes (name, description, playlist_id, query, created_at)
         values (?, ?, ?, ?, ?) returning id`,
      )
      .get(
        theme.name,
        theme.description ?? '',
        theme.playlistId ?? null,
        Schema.encodeSync(QueryJson)(theme.query),
        Date.now(),
      ) as { id: number };
    const kept = new Set(theme.kept);
    const insert = db.query(
      'insert or replace into theme_tracks (theme_id, track_id, verdict) values (?, ?, ?)',
    );
    for (const track of theme.proposed)
      if (!kept.has(track)) insert.run(id, track, 'dropped');
    for (const track of kept) insert.run(id, track, 'kept');
    return id;
  })();

// Songs added to a theme's playlist later are kept, songs removed from it
// are dropped. Returns false when the playlist belongs to no theme.
export const setVerdicts = (
  db: Database,
  playlistId: string,
  trackIds: ReadonlyArray<number>,
  verdict: 'kept' | 'dropped',
) => {
  const theme = db
    .query<{ id: number }, [string]>(
      'select id from themes where playlist_id = ?',
    )
    .get(playlistId);
  if (!theme) return false;
  const upsert = db.query(
    `insert into theme_tracks (theme_id, track_id, verdict) values (?, ?, ?)
     on conflict (theme_id, track_id) do update set verdict = excluded.verdict`,
  );
  db.transaction(() => {
    for (const track of trackIds) upsert.run(theme.id, track, verdict);
  })();
  return true;
};

export const loadThemes = (db: Database): RecordedTheme[] => {
  const verdicts = db.query<{ track_id: number; verdict: string }, [number]>(
    'select track_id, verdict from theme_tracks where theme_id = ? order by track_id',
  );
  return db
    .query<{ id: number; name: string; query: string; created_at: number }, []>(
      'select id, name, query, created_at from themes order by created_at, id',
    )
    .all()
    .map(({ id, name, query, created_at }) => {
      const rows = verdicts.all(id);
      const pick = (v: string) =>
        rows.filter((r) => r.verdict === v).map((r) => r.track_id);
      return {
        id,
        name,
        query: Schema.decodeUnknownSync(QueryJson)(query),
        kept: pick('kept'),
        dropped: pick('dropped'),
        createdAt: created_at,
      };
    });
};
