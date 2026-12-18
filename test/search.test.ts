import type { Database } from 'bun:sqlite';
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDatabase } from '../src/db/db';
import { addSource, upsertTrack } from '../src/db/library';
import { rebuildFts } from '../src/search/fts';
import {
  formatRow,
  ftsQuery,
  type Row,
  type SearchOptions,
  search,
} from '../src/search/search';
import {
  DEFAULT_RANK_PARAMS,
  listeningBoost,
  type ThemeOptions,
  themeSearch,
} from '../src/search/theme';
import { setNever } from '../src/taste/never';

const SQLITE_LIB = '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib';
let db: Database;

const defaults: SearchOptions = {
  mode: 'title',
  query: '',
  limit: 50,
  source: 'any',
  minPlays: 0,
  substring: false,
};

const rankTheme = (options: ThemeOptions) =>
  themeSearch(db, options, DEFAULT_RANK_PARAMS);

const titles = (options: Partial<SearchOptions>) =>
  search(db, { ...defaults, ...options }).map((r) => r.title);

beforeAll(() => {
  db = openDatabase(':memory:', SQLITE_LIB);
  const magic = upsertTrack(db, {
    title: 'Magic',
    artists: [{ name: 'Pilot', spotifyId: 'pilot' }],
    spotifyId: 'magic',
    releaseYear: 1974,
  });
  addSource(db, magic, 'liked');
  const spell = upsertTrack(db, {
    title: 'Under Your Spell',
    artists: [{ name: 'Desire' }],
    releaseYear: 2009,
  });
  for (const ts of [1, 2, 3]) {
    db.query('insert into scrobbles (played_at, track_id) values (?, ?)').run(
      ts,
      spell,
    );
  }
  const magical = upsertTrack(db, {
    title: 'Magical Mystery Tour',
    artists: [{ name: 'The Beatles' }],
    releaseYear: 1967,
  });
  addSource(db, magical, 'catalog', 'beatles');
  upsertTrack(db, { title: 'Går ned', artists: [{ name: 'Synne Sørgjerd' }] });
  db.query(
    "insert into tags (entity, entity_id, tag, weight) values ('track', ?, 'dreamy', 100)",
  ).run(spell);
  db.query(
    "insert into lyrics (track_id, status, plain, fetched_at) values (?, 'hit', ?, 0)",
  ).run(magic, 'Oh oh oh it is magic\nYou know');
  rebuildFts(db);
});

describe('search', () => {
  test('title word match skips longer words, substring finds them', () => {
    expect(titles({ query: 'magic' })).toEqual(['Magic']);
    expect(titles({ query: 'magic', substring: true })).toEqual([
      'Magic',
      'Magical Mystery Tour',
    ]);
    expect(titles({ query: 'magic*' })).toHaveLength(2);
  });

  test('diacritics fold in FTS', () => {
    expect(titles({ query: 'gar' })).toEqual(['Går ned']);
    expect(titles({ mode: 'artist', query: 'sorgjerd' })).toEqual([]);
    expect(titles({ mode: 'artist', query: 'sørgjerd' })).toEqual(['Går ned']);
  });

  test('source filters and play counts', () => {
    expect(titles({ query: 'magic*', source: 'liked' })).toEqual(['Magic']);
    expect(titles({ query: 'magic*', source: 'catalog' })).toEqual([
      'Magical Mystery Tour',
    ]);
    expect(titles({ mode: 'year', query: '2000-2010', minPlays: 3 })).toEqual([
      'Under Your Spell',
    ]);
    expect(titles({ mode: 'year', query: '2000-2010', minPlays: 4 })).toEqual(
      [],
    );
  });

  test('tag and lyrics modes', () => {
    expect(titles({ mode: 'tag', query: 'dreamy' })).toEqual([
      'Under Your Spell',
    ]);
    const [row] = search(db, { ...defaults, mode: 'lyrics', query: 'magic' });
    expect(row?.match).toContain('[magic]');
  });

  test('rows carry sources, plays and tags', () => {
    const [row] = search(db, { ...defaults, mode: 'tag', query: 'dreamy' });
    expect(row).toMatchObject({
      artists: 'Desire',
      primary_artist: 'Desire',
      plays: 3,
      sources: [],
      tags: ['dreamy'],
      spotify_id: null,
    });
  });
});

test('ftsQuery quotes user input', () => {
  expect(ftsQuery('title', 'a "b" OR c*')).toBe(
    'title : ("a" AND """b""" AND "OR" AND "c"*)',
  );
});

test('vibe mode orders by vector distance and applies source filters', () => {
  const vector = (hot: number) => {
    const v = new Float32Array(1024);
    v[hot] = 1;
    return v;
  };
  const insert = db.query(
    'insert into vec_tracks (track_id, embedding) values (?, ?)',
  );
  const ids = db
    .query<{ id: number; title: string }, []>('select id, title from tracks')
    .all();
  const id = (title: string) =>
    BigInt(ids.find((r) => r.title === title)?.id ?? 0);
  insert.run(id('Magic'), vector(0));
  insert.run(id('Under Your Spell'), vector(1));
  insert.run(
    id('Magical Mystery Tour'),
    vector(0).map((x, i) => (i === 1 ? 0.5 : x)),
  );

  expect(titles({ mode: 'vibe', vector: vector(0) })).toEqual([
    'Magic',
    'Magical Mystery Tour',
    'Under Your Spell',
  ]);
  expect(
    titles({ mode: 'vibe', vector: vector(0), source: 'catalog' }),
  ).toEqual(['Magical Mystery Tour']);
});

test('theme search ranks tracks that several signals agree on first', () => {
  const rows = rankTheme({
    words: ['magic', 'spell'],
    tags: ['dreamy'],
    source: 'any',
    minPlays: 0,
    limit: 10,
  });
  // Both hit two lists at rank one, but title and lyrics for "magic" are
  // one piece of evidence, while "spell" in the title and the dreamy tag
  // are two.
  expect(rows.slice(0, 2).map((r) => r.title)).toEqual([
    'Under Your Spell',
    'Magic',
  ]);
  // Scores are scaled by how much the user listens to each track.
  const fit = (title: string) => {
    const row = rows.find((r) => r.title === title);
    return row ? row.score / listeningBoost(row) : 0;
  };
  expect(fit('Under Your Spell')).toBeCloseTo(2 * fit('Magic'), 3);
  expect(rows.find((r) => r.title === 'Magic')?.signals).toEqual([
    'title:magic',
    'lyrics:magic',
  ]);
  expect(rows.find((r) => r.title === 'Under Your Spell')?.signals).toEqual([
    'title:spell',
    'tag:dreamy',
  ]);
});

test('artist vibe ranks tracks by their artist and skips filtered artists', () => {
  const vector = (hot: number, second = 0) => {
    const v = new Float32Array(1024);
    v[hot] = 1;
    v[1] = hot === 1 ? 1 : second;
    return v;
  };
  const artist = (name: string) =>
    BigInt(
      db
        .query<{ id: number }, [string]>(
          'select id from artists where name = ?',
        )
        .get(name)?.id ?? 0,
    );
  const insert = db.query(
    'insert into vec_artists (artist_id, embedding) values (?, ?)',
  );
  insert.run(artist('Pilot'), vector(0));
  insert.run(artist('The Beatles'), vector(0, 0.5));
  insert.run(artist('Desire'), vector(1));

  expect(titles({ mode: 'artist-vibe', vector: vector(0) })).toEqual([
    'Magic',
    'Magical Mystery Tour',
    'Under Your Spell',
  ]);
  // Pilot is closest but has no catalog tracks, so The Beatles rank first.
  expect(
    titles({ mode: 'artist-vibe', vector: vector(0), source: 'catalog' }),
  ).toEqual(['Magical Mystery Tour']);
});

test('artist vibe picks each artist tracks by plays or by a track vector', () => {
  const vector = (hot: number) => {
    const v = new Float32Array(1024);
    v[hot] = 1;
    return v;
  };
  const january = upsertTrack(db, {
    title: 'January',
    artists: [{ name: 'Pilot', spotifyId: 'pilot' }],
  });
  for (const ts of [10, 11, 12, 13, 14]) {
    db.query('insert into scrobbles (played_at, track_id) values (?, ?)').run(
      ts,
      january,
    );
  }
  db.query('insert into vec_tracks (track_id, embedding) values (?, ?)').run(
    BigInt(january),
    vector(3),
  );
  const pilot = (trackVector?: Float32Array) =>
    titles({ mode: 'artist-vibe', vector: vector(0), trackVector }).slice(0, 2);
  // January has the plays, Magic sits on the track vector.
  expect(pilot()).toEqual(['January', 'Magic']);
  expect(pilot(vector(0))).toEqual(['Magic', 'January']);
});

test('excluded tags match as phrases in track and artist tags', () => {
  db.query(
    "insert into tags (entity, entity_id, tag, weight) select 'artist', id, 'heavy metal', 50 from artists where name = 'The Beatles'",
  ).run();
  rebuildFts(db);
  const years = (excludeTags: string[]) =>
    titles({ mode: 'year', query: '1960-2010', excludeTags }).sort();
  expect(years([])).toEqual([
    'Magic',
    'Magical Mystery Tour',
    'Under Your Spell',
  ]);
  expect(years(['metal'])).toEqual(['Magic', 'Under Your Spell']);
  expect(years(['metal', 'dreamy'])).toEqual(['Magic']);
  expect(years(['metal heavy'])).toHaveLength(3);
});

test('theme search runs artist vibe only on a sound', () => {
  const vector = (hot: number) => {
    const v = new Float32Array(1024);
    v[hot] = 1;
    return v;
  };
  const theme = (options: {
    vector?: Float32Array;
    soundVector?: Float32Array;
  }) =>
    rankTheme({
      ...options,
      sound: options.soundVector ? 'dreamy' : undefined,
      words: [],
      tags: [],
      source: 'any',
      minPlays: 0,
      limit: 10,
    });
  // Desire's artist vector points at the sound, so its track leads.
  const rows = theme({ soundVector: vector(1) });
  expect(rows[0]?.title).toBe('Under Your Spell');
  expect(rows[0]?.signals).toEqual(['artist-vibe']);
  // A vibe alone does not reach artists.
  const vibeOnly = theme({ vector: vector(1) });
  expect(vibeOnly.flatMap((r) => r.signals)).not.toContain('artist-vibe');
});

test('theme search lists covers under the best ranked version', () => {
  const cover = upsertTrack(db, {
    title: 'Magic - Live',
    artists: [{ name: 'Cover Band' }],
  });
  rebuildFts(db);
  const rows = rankTheme({
    words: ['magic'],
    tags: [],
    source: 'any',
    minPlays: 0,
    limit: 10,
  });
  const magic = rows.filter((r) => r.title.startsWith('Magic'));
  expect(magic.map((r) => r.title)).toEqual(['Magic']);
  expect(magic[0]?.versions?.map((v) => v.id)).toEqual([cover]);
});

test('theme search leaves out posted songs in every version by their artist', () => {
  const options = {
    words: ['magic'],
    tags: [],
    source: 'any' as const,
    minPlays: 0,
    limit: 10,
  };
  const magic = rankTheme(options).find((r) => r.title === 'Magic');
  if (!magic) throw new Error('Magic not found');
  const titles = rankTheme({ ...options, posted: [magic.id] }).map(
    (r) => r.title,
  );
  expect(titles).not.toContain('Magic');
  // Another artist's song with the posted title stays, marked.
  const cover = rankTheme({ ...options, posted: [magic.id] }).find(
    (r) => r.title === 'Magic - Live',
  );
  expect(cover?.signals).toContain('title of a posted song');
});

test('listening boost favors played and liked tracks', () => {
  const boost = (plays: number, sources: string[] = ['playlist']) =>
    listeningBoost({ plays, sources });
  expect(boost(0)).toBeLessThan(1);
  expect(boost(0, ['liked'])).toBeGreaterThan(1);
  expect(boost(75)).toBeGreaterThan(boost(5));
  // Plays tip close calls but never double a score.
  expect(boost(500, ['liked'])).toBeLessThan(2);
});

test('plain searches rank played songs above unplayed library songs', () => {
  expect(titles({ mode: 'year', query: '1960-2010' })[0]).toBe(
    'Under Your Spell',
  );
});

test('clean leaves out explicit tracks and keeps unknown ones', () => {
  db.run("update tracks set explicit = 1 where title = 'Under Your Spell'");
  db.run("update tracks set explicit = 0 where title = 'Magic'");
  try {
    const [row] = search(db, { ...defaults, query: 'spell' });
    expect(row?.explicit).toBe(true);
    expect(
      titles({ mode: 'year', query: '1960-2010', clean: true }).sort(),
    ).toEqual(['Magic', 'Magical Mystery Tour']);
  } finally {
    db.run('update tracks set explicit = null');
  }
});

test('never-pick artists are left out except where the query names them', () => {
  expect(setNever(db, 'The Beatles', true)).toContain('never picked');
  try {
    expect(titles({ query: 'magic*' })).not.toContain('Magical Mystery Tour');
    const [row] = search(db, { ...defaults, mode: 'artist', query: 'beatles' });
    expect(row?.never).toBe(true);
    expect(formatRow(row as Row)).toContain('never pick');
    expect(setNever(db, 'Nobody Here', true)).toContain('No artist named');
  } finally {
    setNever(db, 'the beatles', false);
  }
  expect(titles({ query: 'magic*' })).toContain('Magical Mystery Tour');
});

test('theme search drops tracks closer to an avoided theme than to the vibe', () => {
  const vector = (hot: number) => {
    const v = new Float32Array(1024);
    v[hot] = 1;
    return v;
  };
  const theme = (avoidVectors?: Float32Array[]) =>
    rankTheme({
      vector: vector(0),
      avoidVectors,
      words: ['spell'],
      tags: [],
      source: 'any',
      minPlays: 0,
      limit: 10,
    }).map((r) => r.title);
  // Under Your Spell sits on the avoided axis, so even its title match
  // does not keep it. Magical Mystery Tour leans toward the vibe.
  expect(theme()).toContain('Under Your Spell');
  const avoided = theme([vector(1)]);
  expect(avoided).not.toContain('Under Your Spell');
  expect(avoided).toContain('Magical Mystery Tour');
  expect(() =>
    rankTheme({
      avoidVectors: [vector(1)],
      words: [],
      tags: [],
      source: 'any',
      minPlays: 0,
      limit: 10,
    }),
  ).toThrow();
});

// A fresh database, so the playlists here do not change the shared one.
const playlistFixture = () => {
  const pdb = openDatabase(':memory:', SQLITE_LIB);
  const playlist = (id: string, name: string, owned = 1) =>
    pdb
      .query(
        "insert into playlists (spotify_id, name, owned, status) values (?, ?, ?, 'ok')",
      )
      .run(id, name, owned);
  playlist('jul', 'Jul');
  playlist('xmas', 'indie christmas');
  playlist('friday', 'Friday christmas');
  playlist('followed', 'Christmas Hardstyle', 0);
  pdb
    .query(
      "insert into themes (name, playlist_id, created_at) values ('Friday christmas', 'friday', 0)",
    )
    .run();
  const track = (title: string, playlists: string[], plays = 0) => {
    const id = upsertTrack(pdb, { title, artists: [{ name: title }] });
    for (const p of playlists) addSource(pdb, id, 'playlist', p);
    for (let ts = 0; ts < plays; ts++)
      pdb
        .query('insert into scrobbles (played_at, track_id) values (?, ?)')
        .run(ts, id);
    return id;
  };
  track('Snill i år', ['jul', 'xmas'], 84);
  track('Hjem til deg', ['jul'], 61);
  track('Ho Hey', ['xmas']);
  track('Only on Friday', ['friday']);
  track('Hardstyle Bells', ['followed']);
  rebuildFts(pdb);
  return pdb;
};

test('playlist mode matches words in playlist names and skips theme playlists', () => {
  const pdb = playlistFixture();
  const find = (query: string, asOf?: number) =>
    search(pdb, { ...defaults, mode: 'playlist', query, asOf });
  // Most played first; case and word boundaries as in FTS.
  expect(find('jul').map((r) => r.title)).toEqual([
    'Snill i år',
    'Hjem til deg',
  ]);
  expect(find('ju')).toEqual([]);
  expect(find('ju*')).toHaveLength(2);
  // A followed playlist is someone else's naming. A playlist ft made for
  // a recorded theme is fair evidence for later themes, but a replay as of
  // that theme must not see it: it is the answer key.
  expect(find('christmas').map((r) => r.title)).toEqual([
    'Snill i år',
    'Ho Hey',
    'Only on Friday',
  ]);
  expect(find('christmas', 1).map((r) => r.title)).toContain('Only on Friday');
  expect(find('christmas', 0).map((r) => r.title)).toEqual([
    'Snill i år',
    'Ho Hey',
  ]);
  expect(find('christmas')[0]?.match).toBe('playlist: indie christmas');
});

test('theme search counts matching playlists as one piece of evidence', () => {
  const pdb = playlistFixture();
  const rows = themeSearch(
    pdb,
    {
      words: ['jul', 'christmas'],
      tags: [],
      source: 'any',
      minPlays: 0,
      limit: 10,
      asOf: 0,
    },
    DEFAULT_RANK_PARAMS,
  );
  expect(rows.map((r) => r.title)).toEqual([
    'Snill i år',
    'Hjem til deg',
    'Ho Hey',
  ]);
  expect(rows[0]?.signals).toEqual(['playlist:jul', 'playlist:christmas']);
  // In two matching playlists, yet scored as a single top hit.
  const fit = rows[0] ? rows[0].score / listeningBoost(rows[0]) : 0;
  expect(fit).toBeCloseTo(DEFAULT_RANK_PARAMS.weights.playlist / 61, 3);
});
