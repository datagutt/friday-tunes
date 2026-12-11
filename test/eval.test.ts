import type { Database } from 'bun:sqlite';
import { beforeAll, expect, test } from 'bun:test';
import { openDatabase } from '../src/db/db';
import { upsertTrack } from '../src/db/library';
import { formatReport, scoreRanking } from '../src/search/eval';
import type { ThemeRow } from '../src/search/theme';
import {
  loadThemes,
  recordTheme,
  setVerdicts,
  unknownTracks,
} from '../src/taste/themes';
import { SQLITE_LIB } from './helpers';

let db: Database;
let war: number;
let peace: number;
let guns: number;

beforeAll(() => {
  db = openDatabase(':memory:', SQLITE_LIB);
  war = upsertTrack(db, { title: 'War', artists: [{ name: 'Edwin Starr' }] });
  peace = upsertTrack(db, {
    title: 'Give Peace a Chance',
    artists: [{ name: 'Plastic Ono Band' }, { name: 'John Lennon' }],
  });
  guns = upsertTrack(db, {
    title: '21 Guns',
    artists: [{ name: 'Green Day' }],
  });
});

test('a recorded theme keeps its query and turns unkept proposals into drops', () => {
  recordTheme(db, {
    name: 'Peace',
    playlistId: 'abc',
    query: {
      vibe: 'peace',
      avoid: [],
      words: ['war'],
      tags: [],
      excludeTags: [],
      posted: [],
      clean: false,
      source: 'any',
    },
    kept: [war, peace],
    proposed: [war, peace, guns],
  });
  const [theme] = loadThemes(db);
  expect(theme?.query.words).toEqual(['war']);
  expect(theme?.kept).toEqual([war, peace].sort((a, b) => a - b));
  expect(theme?.dropped).toEqual([guns]);

  // Later playlist edits move songs between kept and dropped.
  expect(setVerdicts(db, 'abc', [guns], 'kept')).toBe(true);
  expect(setVerdicts(db, 'abc', [war], 'dropped')).toBe(true);
  expect(setVerdicts(db, 'other', [war], 'dropped')).toBe(false);
  const [edited] = loadThemes(db);
  expect(edited?.kept).toEqual([peace, guns].sort((a, b) => a - b));
  expect(edited?.dropped).toEqual([war]);
});

test('unknown track IDs are reported once', () => {
  expect(unknownTracks(db, [war, 999999, 999999])).toEqual([999999]);
});

test('recall and gain count kept tracks by rank, versions included', () => {
  // War ranks first, Give Peace a Chance 30th as a version, 21 Guns not at all.
  const rows = Array.from({ length: 60 }, (_, i) => ({
    id: i === 0 ? war : 1000 + i,
    ...(i === 29 ? { versions: [{ id: peace }] } : {}),
  })) as unknown as ThemeRow[];
  const score = scoreRanking('Peace', [war, peace, guns], rows);
  expect(score.found).toEqual({ 20: 1, 50: 2 });
  expect(score.gain).toBeCloseTo((1 + 1 / Math.log2(31)) / 3);
  expect(score.misses).toEqual([{ id: guns, rank: undefined }]);
  expect(formatReport([score], (id) => `#${id}`)).toContain(
    'mean over 1 themes: @20  33%  @50  67%',
  );
});

test('themes recorded before posted songs existed load with none', () => {
  db.query(
    "insert into themes (name, description, query, created_at) values ('Old', '', '{\"vibe\":\"old\"}', 0)",
  ).run();
  const old = loadThemes(db).find((t) => t.name === 'Old');
  expect(old?.query.posted).toEqual([]);
});
