// tar-stream's own types (from 3.3.0) give a stream's chunks as unknown. They are Buffers when
// the scripts run; these helpers check that, where a cast would only claim it.
export function chunkBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  throw new TypeError("An archive stream produced a chunk that is not bytes.");
}

// tar-stream's entry callback accepts an Error; a catch clause gives unknown.
export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
