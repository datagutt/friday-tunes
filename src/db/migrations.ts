// Applied in order and tracked with `pragma user_version`. Never edit a
// shipped migration; append a new one instead, because existing databases
// already hold the old shape.

export const EMBED_DIMS = 1024;

export const migrations: ReadonlyArray<string> = [
  `
  create table artists (
    id integer primary key,
    spotify_id text unique,
    name text not null,
    name_norm text not null,
    followed integer not null default 0,
    lastfm_playcount integer,
    lastfm_rank integer,
    tags_fetched_at integer,
    catalog_synced_at integer
  );
  create index artists_name_norm on artists(name_norm);

  -- One row per song, not per Spotify ID: album, single and remaster
  -- versions share a match_key and collapse here. spotify_id is the
  -- preferred playable version; track_spotify_ids maps every ID seen.
  create table tracks (
    id integer primary key,
    match_key text not null unique,
    spotify_id text,
    isrc text,
    title text not null,
    title_norm text not null,
    album text,
    album_spotify_id text,
    release_year integer,
    duration_ms integer,
    resolve_status text,
    resolved_at integer,
    tags_fetched_at integer,
    embed_hash text
  );
  create index tracks_spotify_id on tracks(spotify_id);

  create table track_spotify_ids (
    spotify_id text primary key,
    track_id integer not null references tracks(id) on delete cascade
  ) without rowid;

  create table track_artists (
    track_id integer not null references tracks(id) on delete cascade,
    artist_id integer not null references artists(id) on delete cascade,
    position integer not null,
    primary key (track_id, artist_id)
  ) without rowid;
  create index track_artists_artist on track_artists(artist_id);

  -- source_ref is the playlist ID for 'playlist', the time range for
  -- 'top', and the artist's Spotify ID for 'catalog'.
  create table track_sources (
    track_id integer not null references tracks(id) on delete cascade,
    source text not null,
    source_ref text not null default '',
    added_at integer,
    primary key (track_id, source, source_ref)
  ) without rowid;
  create index track_sources_ref on track_sources(source, source_ref);

  create table playlists (
    spotify_id text primary key,
    name text not null,
    owned integer not null,
    snapshot_id text,
    track_count integer,
    status text not null,
    synced_at integer
  );

  create table scrobbles (
    played_at integer not null,
    track_id integer not null references tracks(id) on delete cascade,
    primary key (played_at, track_id)
  ) without rowid;
  create index scrobbles_track on scrobbles(track_id);

  create view track_plays as
    select track_id, count(*) as plays, min(played_at) as first_played,
      max(played_at) as last_played
    from scrobbles group by track_id;

  create table top_snapshots (
    taken_at integer not null,
    kind text not null,
    time_range text not null,
    rank integer not null,
    spotify_id text not null,
    primary key (taken_at, kind, time_range, rank)
  ) without rowid;

  create table tags (
    entity text not null,
    entity_id integer not null,
    tag text not null,
    weight integer not null,
    primary key (entity, entity_id, tag)
  ) without rowid;
  create index tags_tag on tags(tag);

  create table lyrics (
    track_id integer primary key references tracks(id) on delete cascade,
    status text not null,
    source text,
    plain text,
    instrumental integer not null default 0,
    fetched_at integer not null
  );

  create virtual table tracks_fts using fts5(
    title, artists, album, tags, lyrics,
    tokenize = 'unicode61 remove_diacritics 2'
  );

  create virtual table vec_tracks using vec0(
    track_id integer primary key,
    embedding float[${EMBED_DIMS}] distance_metric=cosine
  );

  create table sync_state (
    key text primary key,
    value text not null
  );
  `,
  `
  -- Spotify discographies fill in slowly, album by album, so progress is
  -- kept per album and an artist is done once every album is fetched.
  create table spotify_albums (
    spotify_id text primary key,
    artist_id integer not null references artists(id) on delete cascade,
    name text not null,
    release_date text,
    tracks_synced_at integer
  );
  create index spotify_albums_pending on spotify_albums(artist_id, tracks_synced_at);
  alter table artists add column spotify_albums_at integer;
  `,
  `
  -- Genius explains what a song is about: its About text and the
  -- listener annotations. That reaches themes that titles, tags and lyrics
  -- miss, like a song's backstory or hidden meaning.
  create table genius (
    track_id integer primary key references tracks(id) on delete cascade,
    status text not null,
    genius_id integer,
    about text,
    annotations text,
    fetched_at integer not null
  );

  drop table tracks_fts;
  create virtual table tracks_fts using fts5(
    title, artists, album, tags, lyrics, meaning,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  `,
  `
  -- Mood themes are mostly about how an artist sounds, which per-track
  -- text barely says, so artists get their own embedding from their tags.
  -- Bios are stored for text search but not embedded. A null bio is a
  -- miss, kept so the fetch is not repeated every run.
  create table artist_bios (
    artist_id integer not null references artists(id) on delete cascade,
    source text not null,
    bio text,
    fetched_at integer not null,
    primary key (artist_id, source)
  ) without rowid;

  alter table artists add column embed_hash text;

  create virtual table vec_artists using vec0(
    artist_id integer primary key,
    embedding float[${EMBED_DIMS}] distance_metric=cosine
  );
  `,
  `
  -- A local LLM's account of what each song is about, and the playlist
  -- themes it would fit. Titles and lyrics say what a song mentions; this
  -- says what it is about, like a cheerful tune about nuclear war. A miss
  -- is model output that did not parse. input_hash covers the prompt, the
  -- model and the song text, so changing any of them redoes the song.
  create table summaries (
    track_id integer primary key references tracks(id) on delete cascade,
    status text not null,
    summary text,
    themes text,
    language text,
    input_hash text not null,
    created_at integer not null
  );

  create virtual table vec_summaries using vec0(
    track_id integer primary key,
    embedding float[${EMBED_DIMS}] distance_metric=cosine
  );

  drop table tracks_fts;
  create virtual table tracks_fts using fts5(
    title, artists, album, tags, lyrics, meaning, about,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  `,
  `
  -- Spotify's explicit flag, so a playlist for a work channel can leave
  -- out explicit songs. Null means unknown: the track has no Spotify
  -- version yet, or was stored before this column existed.
  alter table tracks add column explicit integer;
  `,
  `
  -- Who sings on a song, for themes like "duets with male and female
  -- vocals". Spotify credits producers and DJs as artists, so the singers
  -- come from Genius credits where Genius has the song; a track without
  -- rows here falls back to its Spotify artists.
  create table track_singers (
    track_id integer not null references tracks(id) on delete cascade,
    artist_id integer not null references artists(id) on delete cascade,
    primary key (track_id, artist_id)
  ) without rowid;
  create index track_singers_artist on track_singers(artist_id);
  alter table genius add column credits_at integer;
  alter table artists add column genius_id integer;

  -- Whether an artist sings as a woman, a man, or a band with both, per
  -- source. A null voice is a miss, kept so the lookup is not repeated
  -- every run. artists.voice and tracks.vocals are derived from this and
  -- the singers by rebuildVoices, so searches filter on a plain column.
  create table artist_voices (
    artist_id integer not null references artists(id) on delete cascade,
    source text not null,
    voice text,
    fetched_at integer not null,
    primary key (artist_id, source)
  ) without rowid;
  alter table artists add column voice text;
  alter table tracks add column vocals text;
  `,
  `
  -- Genius also names people who worked on a song without singing on it:
  -- Massive Attack on Teardrop, producers Spotify credits as artists.
  -- Keeping them lets every other Spotify artist count as a singer, so a
  -- remix's featured singer still counts when Genius matched the original.
  -- Credits fetched before this are fetched again.
  create table track_credits (
    track_id integer not null references tracks(id) on delete cascade,
    artist_id integer not null references artists(id) on delete cascade,
    sings integer not null,
    primary key (track_id, artist_id)
  ) without rowid;
  create index track_credits_artist on track_credits(artist_id);
  drop table track_singers;
  update genius set credits_at = null;
  `,
  `
  -- A theme and how it ended: the playlist ft made for it, the ft theme
  -- arguments that found its songs (JSON, replayed by ft eval and ft learn)
  -- and a verdict per track. Kept means on the playlist. Dropped means
  -- proposed and turned down, or removed from the playlist later.
  create table themes (
    id integer primary key,
    name text not null,
    description text not null default '',
    playlist_id text unique,
    query text not null default '{}',
    created_at integer not null
  );
  create table theme_tracks (
    theme_id integer not null references themes(id) on delete cascade,
    track_id integer not null references tracks(id) on delete cascade,
    verdict text not null check (verdict in ('kept', 'dropped')),
    primary key (theme_id, track_id)
  ) without rowid;
  create index theme_tracks_track on theme_tracks(track_id);
  `,
  `
  -- Artists the user never wants on a playlist. Keyed by normalized name,
  -- because one name can have several artist rows.
  create table never_artists (
    name_norm text primary key,
    name text not null,
    added_at integer not null
  ) without rowid;
  `,
  `
  -- The taste model ft learn fits: a linear score over track embeddings
  -- that tells songs the user keeps from ones they pass over. Strength is
  -- how far it may move a theme score. No row means no model.
  create table taste_model (
    id integer primary key check (id = 1),
    weights blob not null,
    bias real not null,
    strength real not null,
    themes integer not null,
    trained_at integer not null
  );
  `,
  `
  -- The resolver searched Spotify with remaster suffixes in the title and
  -- missed songs Spotify has. Misses are cached for 30 days, so clear them
  -- to look those songs up again with the bare title.
  update tracks set resolve_status = null, resolved_at = null
  where resolve_status = 'miss';
  `,
  `
  -- Ranking weights ft learn fitted and saved because they beat the ones
  -- in use on themes left out of the fit. No row means the defaults in
  -- src/search/theme.ts.
  create table rank_params (
    id integer primary key check (id = 1),
    params text not null,
    themes integer not null,
    trained_at integer not null
  );
  `,
];
