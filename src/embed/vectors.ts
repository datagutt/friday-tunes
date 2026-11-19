import type { Database } from 'bun:sqlite';

export type VectorTable = 'vec_tracks' | 'vec_summaries';

export const embeddingReader = (db: Database, table: VectorTable) => {
  const query = db.query<{ embedding: Uint8Array }, [number]>(
    `select embedding from ${table} where track_id = ?`,
  );
  return (trackId: number): Float32Array | undefined => {
    const blob = query.get(trackId)?.embedding;
    if (!blob) return undefined;
    return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  };
};

export const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
};

export const cosineDistance = (a: Float32Array, b: Float32Array) =>
  1 - dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
