import type { Database } from 'bun:sqlite';
import { Effect } from 'effect';
import { embed } from '../embed/ollama';
import { cosineDistance, embeddingReader } from '../embed/vectors';
import { songKey } from '../normalize';
import {
  loadTasteModel,
  scoreTracks,
  type Taste,
  tasteFactor,
} from '../taste/model';
import type { Vocals } from '../voices/voices';
import {
  type Mode,
  type Row,
  type SearchOptions,
  type SourceFilter,
  search,
} from './search';

// Reciprocal rank fusion constant. 60 is the value from the original RRF
// paper; it keeps one list's top hit from outweighing broad agreement.
const RRF_K = 60;

// How many candidates each signal adds. Lyrics and Genius notes match
// common words almost anywhere ("fall", "rain"), so only their best hits
// count.
const DEPTH = {
  vibe: 200,
  'about-vibe': 200,
  'artist-vibe': 200,
  title: 200,
  lyrics: 50,
  meaning: 50,
  about: 100,
  tag: 200,
  playlist: 200,
} satisfies Partial<Record<Mode, number>>;

export type SignalMode = keyof typeof DEPTH;
export const SIGNAL_MODES = Object.keys(DEPTH) as ReadonlyArray<SignalMode>;

// ft learn fits weights on a handful of themes. A weight of 0 would let
// those few themes switch a signal off for every later theme, so a song
// whose summary says Christmas could count for nothing on a Christmas
// theme. Weights only matter as ratios, so this floor keeps every signal
// at an eighth of the strongest at worst.
export const MIN_SIGNAL_WEIGHT = 0.5;

export interface RankParams {
  /** Scales each signal's RRF score. */
  readonly weights: Readonly<Record<SignalMode, number>>;
  readonly playsBoost: number;
  readonly likedBoost: number;
  readonly unplayed: number;
}

// The vibe signals carry a theme's mood and count double. Genius notes
// hold release dates and chart trivia, where month and season words match
// by accident. Summaries are short and on topic, so a word in one is
// better evidence than a word in the lyrics. A playlist the user named
// after the theme is their own curation and counts like a vibe.
//
// A playlist is played to a room of coworkers, so a song the user knows
// beats an equally fitting one they never listened to. The boost grows
// with the log of plays and stays small next to the signals: 75 plays add
// about a third, so fit still decides. A track that is neither liked nor
// played usually came in with an imported playlist or an artist catalog.
//
// These are the starting values. `ft learn` fits new ones on recorded
// themes and saves them when they rank kept songs higher on themes left
// out of the fit; `ft theme` then uses the saved ones.
export const DEFAULT_RANK_PARAMS: RankParams = {
  weights: {
    vibe: 2,
    'about-vibe': 2,
    'artist-vibe': 2,
    title: 1,
    lyrics: 1,
    meaning: 0.5,
    about: 1,
    tag: 1,
    playlist: 2,
  },
  playsBoost: 0.08,
  likedBoost: 0.1,
  unplayed: 0.9,
};

export const listeningBoost = (
  row: Pick<Row, 'plays' | 'sources'>,
  params: RankParams = DEFAULT_RANK_PARAMS,
) => {
  const liked = row.sources.includes('liked');
  if (row.plays === 0 && !liked) return params.unplayed;
  return (
    1 +
    params.playsBoost * Math.log1p(row.plays) +
    (liked ? params.likedBoost : 0)
  );
};

export interface ThemeOptions {
  readonly vibe?: string;
  readonly vector?: Float32Array;
  /**
   * Genres and sound for the artist vibe search. Artist embeddings come
   * from tags, which name genres and instruments but rarely moods or
   * seasons, so "autumn" finds noise where "indie folk, acoustic" works.
   * Without it, the artist search does not run.
   */
  readonly sound?: string;
  readonly soundVector?: Float32Array;
  /**
   * Neighbouring themes to keep out, such as "christmas" for Halloween.
   * Embeddings place holidays, seasons and moods close together, so a
   * Halloween vibe also finds Christmas songs that mention ghost stories.
   * A track closer to any of these than to the vibe is dropped.
   */
  readonly avoid?: ReadonlyArray<string>;
  readonly avoidVectors?: ReadonlyArray<Float32Array>;
  readonly words: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly excludeTags?: ReadonlyArray<string>;
  /** Track IDs already posted; their songs, in every version, stay out. */
  readonly posted?: ReadonlyArray<number>;
  readonly clean?: boolean;
  readonly vocals?: Vocals;
  readonly source: SourceFilter;
  readonly minPlays: number;
  readonly limit: number;
  /** Replays only: see SearchOptions.asOf. */
  readonly asOf?: number;
}

// One embedding call for all queries.
export const themeVectors = (
  vibe?: string,
  sound?: string,
  avoid: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const queries = [vibe, sound].filter((q) => q !== undefined);
    const vectors =
      queries.length + avoid.length ? yield* embed([...queries, ...avoid]) : [];
    return {
      vector: vibe ? vectors[0] : undefined,
      soundVector: sound ? vectors[vibe ? 1 : 0] : undefined,
      avoidVectors: vectors.slice(queries.length),
    };
  });

// A track is judged in both embedding spaces it has: its own text and its
// summary. Either one leaning toward an avoided theme is enough, because
// the summary often names the holiday where the lyrics do not.
const leansAway = (
  db: Database,
  ids: Iterable<number>,
  vibe: Float32Array,
  avoid: ReadonlyArray<Float32Array>,
) => {
  const readers = (['vec_tracks', 'vec_summaries'] as const).map((table) =>
    embeddingReader(db, table),
  );
  const away = new Set<number>();
  for (const id of ids) {
    for (const read of readers) {
      const embedding = read(id);
      if (!embedding) continue;
      const toVibe = cosineDistance(embedding, vibe);
      if (avoid.some((a) => cosineDistance(embedding, a) < toVibe)) {
        away.add(id);
        break;
      }
    }
  }
  return away;
};

export interface ThemeVersion {
  readonly id: number;
  readonly title: string;
  readonly artists: string;
  readonly plays: number;
  readonly sources: ReadonlyArray<string>;
}

export interface ThemeRow extends Row {
  readonly score: number;
  /** Which searches found the track, such as "title:magic" or "vibe". */
  readonly signals: ReadonlyArray<string>;
  /** Lower ranked covers and versions of the same song, if any. */
  readonly versions?: ReadonlyArray<ThemeVersion>;
}

/** A track some signal found, before any weights apply. */
export interface Candidate {
  readonly row: Row;
  /** Covers and versions of one song share this key. */
  readonly songKey: string;
  readonly hits: ReadonlyArray<{
    readonly mode: SignalMode;
    readonly group: string;
    readonly rank: number;
  }>;
  readonly signals: ReadonlyArray<string>;
}

// A posted song is out in every recording by its artist: remasters, live
// takes and edits would repeat it in the thread. Titles alone say too
// little, since "Angels" by The xx and by Robbie Williams are different
// songs, so a same-titled track by another artist stays and is marked for
// the agent to judge; it may be a cover.
const PRIMARY_ARTIST = `select a.name_norm from track_artists ta
  join artists a on a.id = ta.artist_id
  where ta.track_id = ? order by ta.position limit 1`;

const postedSongs = (db: Database, ids: ReadonlyArray<number>) => {
  const title = db.query<{ title: string }, [number]>(
    'select title from tracks where id = ?',
  );
  const artist = db.query<{ name_norm: string }, [number]>(PRIMARY_ARTIST);
  const songs = new Map<string, Set<string>>();
  for (const id of ids) {
    const row = title.get(id);
    if (!row) continue;
    const key = songKey(row.title);
    const artists = songs.get(key) ?? new Set<string>();
    artists.add(artist.get(id)?.name_norm ?? '');
    songs.set(key, artists);
  }
  return {
    titles: songs,
    sameArtist: (id: number, key: string) =>
      songs.get(key)?.has(artist.get(id)?.name_norm ?? '') ?? false,
  };
};

// No single signal is reliable: tags are sparse, lyrics, Genius notes and
// summaries cover part of the library, titles are literal, and track
// embeddings drift toward title words. A track that several signals agree
// on ranks first.
//
// One word searched in title, lyrics, Genius notes and summaries is one
// piece of evidence, not three, so a word's fields share a group and only
// the best of them counts. Otherwise a song that mentions "rain" in passing
// outranks one the vibe search found.
export const collectCandidates = (
  db: Database,
  options: ThemeOptions,
): Candidate[] => {
  const avoidVectors = options.avoidVectors ?? [];
  if (avoidVectors.length > 0 && !options.vector)
    throw new Error('Avoiding a theme needs a vibe to compare against');
  const found = new Map<
    number,
    { row: Row; hits: Candidate['hits'][number][]; signals: string[] }
  >();
  const run = (
    mode: SignalMode,
    query: string,
    group: string,
    vectors: Pick<SearchOptions, 'vector' | 'trackVector'> = {},
  ) => {
    const rows = search(db, {
      mode,
      query,
      limit: DEPTH[mode],
      source: options.source,
      minPlays: options.minPlays,
      substring: false,
      excludeTags: options.excludeTags,
      asOf: options.asOf,
      clean: options.clean,
      vocals: options.vocals,
      ...vectors,
    });
    const signal = mode.endsWith('vibe') ? mode : `${mode}:${query}`;
    rows.forEach((row, rank) => {
      const entry = found.get(row.id) ?? { row, hits: [], signals: [] };
      entry.hits.push({ mode, group, rank });
      entry.signals.push(signal);
      // Keep a lyrics or Genius snippet if any signal produced one. A
      // summary snippet would repeat the row's `about`.
      if (row.match && !entry.row.match && !signal.startsWith('about:'))
        entry.row = { ...entry.row, match: row.match };
      found.set(row.id, entry);
    });
  };

  if (options.vector) {
    run('vibe', options.vibe ?? '', 'vibe', { vector: options.vector });
    run('about-vibe', options.vibe ?? '', 'about-vibe', {
      vector: options.vector,
    });
  }
  // Artists are found by how they sound and contribute the tracks closest
  // to the vibe. Without a sound there is nothing to match artists on:
  // artist tags name genres, so a subject like "peace" lands on arbitrary
  // artists.
  if (options.soundVector) {
    run('artist-vibe', options.sound ?? '', 'artist-vibe', {
      vector: options.soundVector,
      trackVector: options.vector,
    });
  }
  for (const word of options.words) {
    for (const mode of ['title', 'lyrics', 'meaning', 'about'] as const) {
      run(mode, word, `word:${word}`);
    }
  }
  for (const tag of options.tags) run('tag', tag, `tag:${tag}`);
  // One group for every word: a song in two matching playlists, or in one
  // that matches two words, is still one piece of evidence.
  for (const word of options.words) run('playlist', word, 'playlist');

  const away =
    options.vector && avoidVectors.length > 0
      ? leansAway(db, found.keys(), options.vector, avoidVectors)
      : new Set<number>();
  const posted = postedSongs(db, options.posted ?? []);
  return [...found.values()]
    .filter((entry) => !away.has(entry.row.id))
    .map((entry) => ({ ...entry, songKey: songKey(entry.row.title) }))
    .filter(
      (entry) =>
        !posted.titles.has(entry.songKey) ||
        !posted.sameArtist(entry.row.id, entry.songKey),
    )
    .map((entry) =>
      posted.titles.has(entry.songKey)
        ? { ...entry, signals: [...entry.signals, 'title of a posted song'] }
        : entry,
    );
};

const scoreCandidate = (
  candidate: Candidate,
  params: RankParams,
  taste: Taste | undefined,
) => {
  const groups = new Map<string, number>();
  for (const { mode, group, rank } of candidate.hits) {
    const score = params.weights[mode] / (RRF_K + rank + 1);
    groups.set(group, Math.max(groups.get(group) ?? 0, score));
  }
  return (
    [...groups.values()].reduce((sum, s) => sum + s, 0) *
    listeningBoost(candidate.row, params) *
    tasteFactor(taste, candidate.row.id)
  );
};

// A song often appears as the original, covers and live versions. Only
// the best ranked one takes a place in the list; the others ride along,
// so a playlist does not get the same song three times but the choice
// stays visible. A version Spotify is known not to have gives its place,
// at its score, to the best version that may be there, since a playlist
// cannot hold it.
export const rankCandidates = (
  candidates: ReadonlyArray<Candidate>,
  params: RankParams,
  taste: Taste | undefined,
  limit: number,
): ThemeRow[] => {
  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: scoreCandidate(candidate, params, taste),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.candidate.row.plays - a.candidate.row.plays ||
        a.candidate.row.id - b.candidate.row.id,
    );
  const songs = new Map<string, { row: ThemeRow; versions: ThemeVersion[] }>();
  const version = ({
    id,
    title,
    artists,
    plays,
    sources,
  }: Row): ThemeVersion => ({ id, title, artists, plays, sources });
  for (const { candidate, score } of ranked) {
    const { row, signals } = candidate;
    const song = songs.get(candidate.songKey);
    if (song && song.row.on_spotify === false && row.on_spotify !== false) {
      song.versions.push(version(song.row));
      song.row = { ...row, score: song.row.score, signals };
    } else if (song) {
      song.versions.push(version(row));
    } else if (songs.size < limit) {
      songs.set(candidate.songKey, {
        row: { ...row, score: Number(score.toFixed(4)), signals },
        versions: [],
      });
    }
  }
  return [...songs.values()].map(
    ({ row, versions }): ThemeRow =>
      versions.length ? { ...row, versions } : row,
  );
};

// The caller passes the ranking weights: the saved ones live in
// taste/params, which reads the signal list from this module.
export const themeSearch = (
  db: Database,
  options: ThemeOptions,
  params: RankParams,
) => {
  const candidates = collectCandidates(db, options);
  const stored = loadTasteModel(db);
  const taste = stored && {
    scores: scoreTracks(
      db,
      stored.model,
      candidates.map((c) => c.row.id),
    ),
    strength: stored.strength,
  };
  return rankCandidates(candidates, params, taste, options.limit);
};

export interface ArtistGroup {
  readonly artist: string;
  readonly rows: ReadonlyArray<ThemeRow>;
  readonly plays: number;
}

// Several fitting songs by one artist are easy to miss when they sit far
// apart in a long list, and an artist with several usually has more that
// no signal found. Grouping by the first credited artist names them.
export const artistGroups = (rows: ReadonlyArray<ThemeRow>, min = 2) => {
  const groups = new Map<string, ThemeRow[]>();
  for (const row of rows) {
    const artist = row.primary_artist;
    groups.set(artist, [...(groups.get(artist) ?? []), row]);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length >= min)
    .map(
      ([artist, group]): ArtistGroup => ({
        artist,
        rows: group,
        plays: group.reduce((sum, r) => sum + r.plays, 0),
      }),
    )
    .sort(
      (a, b) =>
        b.rows.length - a.rows.length ||
        b.plays - a.plays ||
        a.artist.localeCompare(b.artist),
    );
};
