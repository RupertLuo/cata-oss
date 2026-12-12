import { setTimeout as delay } from "node:timers/promises";

export const PERFORMANCE_SEED = 0x5eed1234;

export function seededValues(count, seed = PERFORMANCE_SEED) {
  let state = seed >>> 0;
  return Array.from({ length: count }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  });
}

export class FaultInjectedFile {
  #bytes = [];
  #closed = false;

  constructor({ latencyMs, maxWriteBytes, enospcAfter = null }) {
    this.latencyMs = latencyMs;
    this.maxWriteBytes = maxWriteBytes;
    this.enospcAfter = enospcAfter;
  }

  get byteLength() {
    return this.#bytes.length;
  }

  get closed() {
    return this.#closed;
  }

  async write(source, offset) {
    if (this.#closed) throw new Error("performance_fixture_closed");
    if (this.latencyMs > 0) await delay(this.latencyMs);
    const remaining = this.enospcAfter === null ? Infinity : this.enospcAfter - this.#bytes.length;
    if (remaining <= 0) {
      const error = new Error("performance_fixture_enospc");
      error.code = "ENOSPC";
      throw error;
    }
    const written = Math.min(source.byteLength - offset, this.maxWriteBytes, remaining);
    for (let index = 0; index < written; index += 1) {
      this.#bytes.push(source[offset + index]);
    }
    return written;
  }

  close() {
    this.#closed = true;
  }
}

export async function writeFully(file, source) {
  let offset = 0;
  try {
    while (offset < source.byteLength) {
      const written = await file.write(source, offset);
      if (!Number.isInteger(written) || written <= 0) throw new Error("performance_fixture_short_write_stalled");
      offset += written;
    }
    return offset;
  } finally {
    file.close();
  }
}

async function writeFullyResult(file, source) {
  try {
    return { status: "written", bytesWritten: await writeFully(file, source), failureCode: null };
  } catch (error) {
    return { status: "failed", bytesWritten: file.byteLength, failureCode: error?.code ?? null };
  }
}

export async function runStorageFaultScenario(profile) {
  const size = profile === "stress" ? 2 * 1024 * 1024 : 256 * 1024;
  const source = Uint8Array.from(seededValues(size), (value) => value & 0xff);
  const successful = new FaultInjectedFile({ latencyMs: 1, maxWriteBytes: 4093 });
  const written = await writeFully(successful, source);
  if (written !== source.byteLength || successful.byteLength !== source.byteLength || !successful.closed) {
    throw new Error("performance_storage_short_write_gate_failed");
  }

  const failing = new FaultInjectedFile({
    latencyMs: 1,
    maxWriteBytes: 4093,
    enospcAfter: Math.floor(source.byteLength / 3),
  });
  const expectedFailure = await writeFullyResult(failing, source);
  if (expectedFailure.status !== "failed"
    || expectedFailure.failureCode !== "ENOSPC"
    || !failing.closed
    || expectedFailure.bytesWritten !== failing.byteLength
    || failing.byteLength >= source.byteLength) {
    throw new Error("performance_storage_enospc_gate_failed");
  }
  return { bytesWritten: written, injectedPartialBytes: failing.byteLength, expectedFailure };
}
