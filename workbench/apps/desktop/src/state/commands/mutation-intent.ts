const intentKey = crypto.getRandomValues(new Uint32Array(4));

// This process-keyed digest is only an in-memory equality token. It is never
// persisted or logged and is not an authentication or authorization primitive.
export function opaqueMutationIntent(value: unknown): string {
  const encoded = canonicalJson(value);
  const bytes = new TextEncoder().encode(encoded);
  const hashes = [...intentKey];
  for (let index = 0; index < bytes.length; index += 1) {
    for (let lane = 0; lane < hashes.length; lane += 1) {
      hashes[lane] = Math.imul(
        hashes[lane] ^ bytes[index] ^ ((index + lane) & 0xff),
        0x01000193 + lane * 2,
      ) >>> 0;
      hashes[lane] = ((hashes[lane] << 13) | (hashes[lane] >>> 19)) >>> 0;
    }
  }
  return hashes.map((value) => value.toString(16).padStart(8, "0")).join("");
}

function canonicalJson(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, candidate: unknown) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return candidate;
    }
    return Object.fromEntries(
      Object.entries(candidate as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right)),
    );
  });
  if (encoded === undefined) throw new TypeError("Mutation intent must be JSON-encodable.");
  return encoded;
}
