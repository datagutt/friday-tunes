import type { Database } from 'bun:sqlite';
import { normalizeArtist } from '../normalize';

export const listNever = (db: Database) => {
  const names = db
    .query<{ name: string }, []>('select name from never_artists order by name')
    .all()
    .map((r) => r.name);
  return names.length ? names.join('\n') : 'No never-pick artists.';
};

// Only names the index knows are accepted, so a typo does not silently
// block nothing.
export const setNever = (db: Database, name: string, never: boolean) => {
  const nameNorm = normalizeArtist(name);
  if (!never) {
    const { changes } = db
      .query('delete from never_artists where name_norm = ?')
      .run(nameNorm);
    return changes
      ? `${name} can be picked again.`
      : `${name} was not on the never-pick list.`;
  }
  const artist = db
    .query<{ name: string }, [string]>(
      'select name from artists where name_norm = ? order by id limit 1',
    )
    .get(nameNorm);
  if (!artist) return `No artist named "${name}" in the index.`;
  db.query(
    'insert or ignore into never_artists (name_norm, name, added_at) values (?, ?, ?)',
  ).run(nameNorm, artist.name, Date.now());
  return `${artist.name} is never picked. Searches leave out every song they are credited on.`;
};
