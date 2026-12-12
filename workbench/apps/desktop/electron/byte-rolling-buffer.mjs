export function createByteRollingBuffer(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError("Byte rolling buffer capacity must be a positive safe integer.");
  }

  const storage = Buffer.allocUnsafe(maxBytes);
  let start = 0;
  let length = 0;

  const append = (value) => {
    const source = Buffer.isBuffer(value)
      ? value
      : ArrayBuffer.isView(value)
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : Buffer.from(String(value), "utf8");
    if (source.length >= maxBytes) {
      source.copy(storage, 0, source.length - maxBytes);
      start = 0;
      length = maxBytes;
      return;
    }

    const discarded = Math.max(0, length + source.length - maxBytes);
    start = (start + discarded) % maxBytes;
    length -= discarded;
    const writeAt = (start + length) % maxBytes;
    const firstLength = Math.min(source.length, maxBytes - writeAt);
    source.copy(storage, writeAt, 0, firstLength);
    source.copy(storage, 0, firstLength);
    length += source.length;
  };

  const bytes = (tailBytes = length) => {
    const outputLength = Math.min(length, Math.max(0, tailBytes));
    if (outputLength === 0) return Buffer.alloc(0);
    const output = Buffer.allocUnsafe(outputLength);
    const readAt = (start + length - outputLength) % maxBytes;
    const firstLength = Math.min(outputLength, maxBytes - readAt);
    storage.copy(output, 0, readAt, readAt + firstLength);
    storage.copy(output, firstLength, 0, outputLength - firstLength);
    return output;
  };

  return {
    append,
    get retainedBytes() { return length; },
    toString(tailBytes = length) {
      const output = bytes(tailBytes);
      let offset = 0;
      while (offset < output.length && (output[offset] & 0xc0) === 0x80) offset += 1;
      let end = output.length;
      for (let index = output.length - 1; index >= offset && index >= output.length - 4; index -= 1) {
        const byte = output[index];
        if ((byte & 0xc0) === 0x80) continue;
        const expected = byte < 0x80 ? 1
          : (byte & 0xe0) === 0xc0 ? 2
            : (byte & 0xf0) === 0xe0 ? 3
              : (byte & 0xf8) === 0xf0 ? 4
                : 1;
        if (output.length - index < expected) end = index;
        break;
      }
      return output.toString("utf8", offset, end);
    },
  };
}
