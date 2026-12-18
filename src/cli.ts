import { Args, Command, Options } from '@effect/cli';
import { BunContext, BunRuntime } from '@effect/platform-bun';
import {
  type ConfigError,
  Console,
  Effect,
  Layer,
  Logger,
  Option,
  Schema,
} from 'effect';
import { Db, DbLive } from './db/db';
import { embed } from './embed/ollama';
import { install, runNow, uninstall } from './schedule';
import { formatReport, runEval, trackLabel } from './search/eval';
import {
  formatRow,
  MODES,
  SOURCE_FILTERS,
  type SourceFilter,
  search,
  VIBE_MODES,
} from './search/search';
import { stats } from './search/stats';
import { artistGroups, themeSearch, themeVectors } from './search/theme';
import { authorize } from './spotify/auth';
import { Spotify } from './spotify/client';
import {
  changePlaylist,
  checkTracks,
  createPlaylist,
  type Missing,
  playlistId,
} from './spotify/playlist';
import { isStale, runSync, STEPS } from './sync';
import { learn } from './taste/learn';
import { listNever, setNever } from './taste/never';
import { loadRankParams } from './taste/params';
import {
  recordTheme,
  setVerdicts,
  type ThemeQuery,
  unknownTracks,
} from './taste/themes';
import { setManualVoice, showVoice } from './voices/manual';
import { VOCALS, VOICES, type Vocals, type Voice } from './voices/voices';

// Console.log from an Effect program cuts piped output off at 64 KiB under
// Bun (`ft theme --json | jq` failed to parse), while the same text written
// to a file arrives whole. Waiting for the write callback delivers it all.
const print = (text: string) =>
  Effect.async<void>((resume) => {
    process.stdout.write(`${text}\n`, () => resume(Effect.void));
  });

const auth = Command.make('auth', {}, () =>
  authorize.pipe(Effect.zipRight(print('Spotify authorized.'))),
).pipe(Command.withDescription('Log in to Spotify in the browser.'));

const sync = Command.make(
  'sync',
  {
    full: Options.boolean('full').pipe(
      Options.withDescription(
        'Re-read everything instead of only what changed since the last sync.',
      ),
    ),
    steps: Options.choice('step', STEPS).pipe(
      Options.repeated,
      Options.withDescription('Run only these steps. Repeat for several.'),
    ),
    summaryMinutes: Options.integer('summary-minutes').pipe(
      Options.optional,
      Options.withDescription(
        'Stop writing summaries after this many minutes. Without it, the summary step runs until every song is done.',
      ),
    ),
  },
  ({ full, steps, summaryMinutes }) =>
    runSync({
      full,
      steps,
      summaryMinutes: Option.getOrUndefined(summaryMinutes),
    }).pipe(
      // Each failed step is already logged with its reason.
      // The hourly job often starts while another sync runs; that is a skip.
      Effect.catchTag('SyncBusy', (e) =>
        Effect.logInfo(`sync skipped: ${e.message}`),
      ),
      Effect.catchTag('SyncFailed', (e) =>
        Console.error(e.message).pipe(
          Effect.zipRight(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
).pipe(Command.withDescription('Update the local index.'));

const syncIfStale = (noSync: boolean) =>
  Effect.gen(function* () {
    if (noSync || !(yield* isStale)) return;
    yield* runSync({ full: false, steps: [] }).pipe(
      Effect.catchAll((error) =>
        Effect.logWarning(`quick sync skipped: ${error.message}`),
      ),
    );
  });

const filterOptions = {
  source: Options.choice('source', SOURCE_FILTERS).pipe(
    Options.withDefault('any' as const),
  ),
  excludeTags: Options.text('exclude-tag').pipe(
    Options.repeated,
    Options.withDescription(
      'Leave out tracks whose own or artist tags match. Repeat for several.',
    ),
  ),
  clean: Options.boolean('clean').pipe(
    Options.withDescription(
      'Leave out songs Spotify marks explicit. Songs without a Spotify version are kept.',
    ),
  ),
  vocals: Options.choice('vocals', VOCALS).pipe(
    Options.optional,
    Options.withDescription(
      'Only songs sung by women and men together (mixed), or by women or men only. Songs with unknown singers are left out.',
    ),
  ),
};

const commonSearchOptions = {
  ...filterOptions,
  limit: Options.integer('limit').pipe(Options.withDefault(50)),
  minPlays: Options.integer('min-plays').pipe(Options.withDefault(0)),
  json: Options.boolean('json'),
  noSync: Options.boolean('no-sync').pipe(
    Options.withDescription('Skip the automatic quick sync of a stale index.'),
  ),
};

const searchCommand = Command.make(
  'search',
  {
    mode: Args.choice(
      MODES.map((m) => [m, m] as [string, (typeof MODES)[number]]),
    ),
    query: Args.text({ name: 'query' }).pipe(Args.atLeast(1)),
    ...commonSearchOptions,
    substring: Options.boolean('substring').pipe(
      Options.withDescription(
        'Title mode: match inside words ("love" finds "lovely").',
      ),
    ),
  },
  (options) =>
    Effect.gen(function* () {
      yield* syncIfStale(options.noSync);
      const db = yield* Db;
      const query = options.query.join(' ');
      const vector = VIBE_MODES.has(options.mode)
        ? (yield* embed([query]))[0]
        : undefined;
      const rows = search(db, {
        ...options,
        query,
        vector,
        vocals: Option.getOrUndefined(options.vocals),
      });
      yield* print(
        options.json
          ? JSON.stringify(rows, null, 2)
          : rows.map(formatRow).join('\n') || 'No matches.',
      );
    }),
).pipe(Command.withDescription('Search the index.'));

// The arguments a theme search runs with. `ft playlist create` takes them
// too, so the theme can be searched again by ft eval and ft learn.
const themeQueryOptions = {
  vibe: Options.text('vibe').pipe(
    Options.optional,
    Options.withDescription(
      'Describe the mood for the track embedding search.',
    ),
  ),
  avoid: Options.text('avoid').pipe(
    Options.repeated,
    Options.withDescription(
      'A neighbouring theme to keep out, such as "christmas" for Halloween. Drops tracks closer to it than to the vibe. Repeat for several.',
    ),
  ),
  sound: Options.text('sound').pipe(
    Options.optional,
    Options.withDescription(
      'Genres and sound for the artist embedding search, such as "indie folk, acoustic". Without it, the artist search does not run.',
    ),
  ),
  words: Options.text('word').pipe(
    Options.repeated,
    Options.withDescription(
      'Match in titles, lyrics, Genius notes, summaries and the names of your own playlists. Repeat for several.',
    ),
  ),
  tags: Options.text('tag').pipe(
    Options.repeated,
    Options.withDescription('Match in Last.fm tags. Repeat for several.'),
  ),
  // Text with a schema, because Options.integer rejects every value once
  // repeated ("'1400' is not a integer").
  posted: Options.text('posted').pipe(
    Options.repeated,
    Options.withSchema(
      Schema.mutable(Schema.Array(Schema.NumberFromString.pipe(Schema.int()))),
    ),
    Options.withDescription(
      'Track ID of a song coworkers already posted. Its versions by the same artist are left out, and other songs with its title are marked. Repeat for several.',
    ),
  ),
  ...filterOptions,
};

const toThemeQuery = (options: {
  readonly vibe: Option.Option<string>;
  readonly sound: Option.Option<string>;
  readonly avoid: ReadonlyArray<string>;
  readonly words: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly posted: ReadonlyArray<number>;
  readonly excludeTags: ReadonlyArray<string>;
  readonly vocals: Option.Option<Vocals>;
  readonly clean: boolean;
  readonly source: SourceFilter;
}): ThemeQuery => ({
  vibe: Option.getOrUndefined(options.vibe),
  sound: Option.getOrUndefined(options.sound),
  avoid: options.avoid,
  words: options.words,
  tags: options.tags,
  posted: options.posted,
  excludeTags: options.excludeTags,
  vocals: Option.getOrUndefined(options.vocals),
  clean: options.clean,
  source: options.source,
});

const themeCommand = Command.make(
  'theme',
  {
    ...themeQueryOptions,
    ...commonSearchOptions,
  },
  (options) =>
    Effect.gen(function* () {
      yield* syncIfStale(options.noSync);
      const db = yield* Db;
      const query = toThemeQuery(options);
      const vectors = yield* themeVectors(query.vibe, query.sound, query.avoid);
      const rows = themeSearch(
        db,
        {
          ...query,
          ...vectors,
          minPlays: options.minPlays,
          limit: options.limit,
        },
        loadRankParams(db),
      );
      if (options.json) {
        yield* print(JSON.stringify(rows, null, 2));
        return;
      }
      const groups = artistGroups(rows);
      yield* print(
        [
          ...rows.map((r) =>
            [
              formatRow(r),
              `        via ${r.signals.join(', ')}`,
              ...(r.versions?.length
                ? [
                    `        also ${r.versions.map((v) => `${v.artists} (${v.id})`).join(', ')}`,
                  ]
                : []),
            ].join('\n'),
          ),
          ...(groups.length
            ? [
                '',
                'Artists with several matches (run ft search artist for their other songs):',
                ...groups.map(
                  (g) =>
                    `  ${g.artist}: ${g.rows.length} songs, ${g.plays} plays (${g.rows.map((r) => `${r.title} ${r.id}`).join(', ')})`,
                ),
              ]
            : []),
        ].join('\n') || 'No matches.',
      );
    }),
).pipe(
  Command.withDescription(
    'Combine vibe, artist vibe, word and tag searches into one ranked list.',
  ),
);

const evalCommand = Command.make('eval', {}, () =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* print(formatReport(yield* runEval(db), trackLabel(db)));
  }),
).pipe(
  Command.withDescription(
    'Score ft theme against recorded themes: how many kept songs rank in the top 20 and 50. The taste model is left out.',
  ),
);

const learnCommand = Command.make('learn', {}, () =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* print(yield* learn(db));
  }),
).pipe(
  Command.withDescription(
    'Fit ranking weights and a taste model on recorded themes. Saves each only when it beats the current ranking on themes left out of the fit.',
  ),
);

const voiceCommand = Command.make(
  'voice',
  {
    artist: Args.text({ name: 'artist' }).pipe(
      Args.withDescription('Artist name, quoted if it has spaces.'),
    ),
    voice: Args.choice(
      [...VOICES, 'clear'].map((v) => [v, v] as [string, Voice | 'clear']),
      { name: 'voice' },
    ).pipe(Args.optional),
  },
  ({ artist, voice }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const report = Option.match(voice, {
        onNone: () => showVoice(db, artist),
        onSome: (v) => setManualVoice(db, artist, v === 'clear' ? null : v),
      });
      yield* print(report);
    }),
).pipe(
  Command.withDescription(
    "Show where an artist's voice comes from, or set it by hand: female, male, mixed (a band where both sing), nonbinary, or clear.",
  ),
);

const artistNever = Command.make(
  'never',
  {
    artist: Args.text({ name: 'artist' }).pipe(
      Args.withDescription('Artist name, quoted if it has spaces.'),
      Args.optional,
    ),
    clear: Args.choice([['clear', true]], { name: 'clear' }).pipe(
      Args.optional,
    ),
  },
  ({ artist, clear }) =>
    Effect.flatMap(Db, (db) =>
      print(
        Option.match(artist, {
          onNone: () => listNever(db),
          onSome: (name) => setNever(db, name, Option.isNone(clear)),
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    'Never pick an artist: theme and other searches leave out their songs, and ft search artist marks them. Add clear to undo. Without a name, lists the artists.',
  ),
);

const artistCommand = Command.make('artist').pipe(
  Command.withSubcommands([artistNever]),
);

const statsCommand = Command.make('stats', {}, () =>
  Effect.flatMap(Db, (db) => print(stats(db))),
).pipe(Command.withDescription('Show index coverage and sync ages.'));

const trackIds = Args.integer({ name: 'track-id' }).pipe(Args.atLeast(1));

const formatMissing = (missing: ReadonlyArray<Missing>) =>
  missing.map((m) => {
    const others = m.alternatives.length
      ? `; other versions: ${m.alternatives.map((a) => `${a.artists} (${a.id})`).join(', ')}`
      : '';
    return `Not on Spotify: ${m.title} - ${m.artists} (${m.id})${others}`;
  });

const parseIds = (text: string) => {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const ids = parts.map(Number);
  const bad = parts.filter((_, i) => !Number.isInteger(ids[i]));
  if (bad.length) throw new Error(`Not track IDs: ${bad.join(', ')}`);
  return ids;
};

// Every playlist made here is a theme, recorded with what was proposed and
// what was kept, so ft learn can learn from the verdict.
const playlistCreate = Command.make(
  'create',
  {
    name: Options.text('name'),
    description: Options.text('description').pipe(Options.withDefault('')),
    proposed: Options.text('proposed').pipe(
      Options.optional,
      Options.withDescription(
        'Every track ID shown to the user, comma or space separated. Proposed IDs left out of the playlist are recorded as turned down.',
      ),
    ),
    ...themeQueryOptions,
    ids: trackIds,
  },
  (options) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const proposed = yield* Effect.try(() =>
        Option.match(options.proposed, {
          onNone: () => [],
          onSome: parseIds,
        }),
      );
      const unknown = unknownTracks(db, [
        ...options.ids,
        ...proposed,
        ...options.posted,
      ]);
      if (unknown.length)
        return yield* Effect.fail(
          new Error(`Unknown track IDs: ${unknown.join(', ')}`),
        );
      const result = yield* createPlaylist({
        ...options,
        trackIds: options.ids,
      });
      recordTheme(db, {
        name: options.name,
        description: options.description,
        playlistId: playlistId(result.url),
        query: toThemeQuery(options),
        kept: options.ids,
        proposed,
      });
      yield* print(
        [
          `Created ${result.url} with ${result.count} tracks.`,
          ...formatMissing(result.missing),
        ].join('\n'),
      );
    }).pipe(Effect.provide(Spotify.Default)),
).pipe(
  Command.withDescription(
    'Create a private Spotify playlist from indexed track IDs and record the theme.',
  ),
);

const playlistChange = (action: 'add' | 'remove') =>
  Command.make(
    action,
    {
      playlist: Args.text({ name: 'playlist' }).pipe(
        Args.withDescription('Playlist link, URI or ID.'),
      ),
      ids: trackIds,
    },
    ({ playlist, ids }) =>
      changePlaylist({ playlist, action, trackIds: ids }).pipe(
        Effect.tap(() =>
          Effect.flatMap(Db, (db) =>
            Effect.sync(() =>
              setVerdicts(
                db,
                playlistId(playlist),
                ids,
                action === 'add' ? 'kept' : 'dropped',
              ),
            ),
          ),
        ),
        Effect.flatMap((result) =>
          print(
            [
              `${action === 'add' ? 'Added' : 'Removed'} ${result.count} tracks ${action === 'add' ? 'to' : 'from'} ${result.url}.`,
              ...formatMissing(result.missing),
            ].join('\n'),
          ),
        ),
        Effect.provide(Spotify.Default),
      ),
  ).pipe(
    Command.withDescription(
      action === 'add'
        ? 'Add indexed track IDs to the end of a playlist.'
        : 'Remove indexed track IDs from a playlist.',
    ),
  );

const playlistCheck = Command.make('check', { ids: trackIds }, ({ ids }) =>
  checkTracks(ids).pipe(
    Effect.flatMap((missing) =>
      print(
        missing.length
          ? formatMissing(missing).join('\n')
          : `All ${new Set(ids).size} tracks are on Spotify.`,
      ),
    ),
    Effect.provide(Spotify.Default),
  ),
).pipe(
  Command.withDescription(
    'Look tracks up on Spotify without changing a playlist, and list the ones that are not there with other versions.',
  ),
);

const playlist = Command.make('playlist').pipe(
  Command.withSubcommands([
    playlistCheck,
    playlistCreate,
    playlistChange('add'),
    playlistChange('remove'),
  ]),
);

const scheduleCommand = (
  name: string,
  description: string,
  effect: Effect.Effect<string, Error | ConfigError.ConfigError>,
) =>
  Command.make(name, {}, () => Effect.flatMap(effect, print)).pipe(
    Command.withDescription(description),
  );

const schedule = Command.make('schedule').pipe(
  Command.withSubcommands([
    scheduleCommand(
      'install',
      'Install the launchd jobs: full sync Fridays 13:00, Spotify and Genius trickle hourly.',
      install,
    ),
    scheduleCommand('uninstall', 'Remove the launchd jobs.', uninstall),
    scheduleCommand('run', 'Start the weekly full sync now.', runNow),
  ]),
);

const root = Command.make('ft').pipe(
  Command.withSubcommands([
    auth,
    sync,
    searchCommand,
    themeCommand,
    evalCommand,
    learnCommand,
    statsCommand,
    artistCommand,
    voiceCommand,
    playlist,
    schedule,
  ]),
);

const cli = Command.run(root, { name: 'friday-tunes', version: '0.1.0' });

// Logs go to stderr so `--json` output on stdout stays parseable.
const StderrLogger = Logger.replace(
  Logger.defaultLogger,
  Logger.prettyLogger({ stderr: true }),
);

cli(process.argv).pipe(
  Effect.provide(Layer.mergeAll(BunContext.layer, DbLive, StderrLogger)),
  (program) => BunRuntime.runMain(program, { disablePrettyLogger: true }),
);
