// Boundary: Main-owned, sender-bound staging for pathless drop/paste files. Only bounded
// chunks cross IPC; declared file sizes are integrity checks, never memory budgets.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { safeArtifactName, validArtifactBase64 } from "./native-file-ipc.mjs";

export const FILE_IMPORT_CHUNK_BYTES = 256 * 1024;

export function registerFileImportIpc({
  ipcMain, tempRoot, runHostFileWriter, nativeFailed, consumeAttachments, consumePptPro, validatePptPro,
  maxSessions = 8, idleTimeoutMs = 60_000,
}) {
  const sessions = new Map();
  const owners = new Map();
  const fail = (error) => nativeFailed("file.import", "attachment_persist_failed", error);
  const detachedFailure = (error) => { fail(error); };

  function refresh(session) {
    clearTimeout(session.timer);
    if (session.closed) return;
    session.timer = setTimeout(() => { void dispose(session).catch(detachedFailure); }, idleTimeoutMs);
    session.timer.unref?.();
  }

  function watch(session) {
    const sender = session.sender;
    let owner = owners.get(sender);
    if (!owner) {
      const owned = new Set();
      const stop = () => {
        for (const item of owned) void dispose(item).catch(detachedFailure);
      };
      const navigate = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) stop(); };
      owner = { owned, stop, navigate };
      owners.set(sender, owner);
      sender.on("destroyed", stop);
      sender.on("render-process-gone", stop);
      sender.on("did-start-navigation", navigate);
    }
    owner.owned.add(session);
  }

  function dispose(session, retainFiles = false) {
    if (session.cleanup) return session.cleanup;
    session.closed = true;
    clearTimeout(session.timer);
    session.cleanup = (async () => {
      try {
        await session.operation.catch(() => {}); // The operation's caller reports its failure.
        const closed = await Promise.allSettled(session.files.map(async (file) => {
          if (file.handle) { await file.handle.close(); file.handle = null; }
        }));
        // Attempt removal even if one descriptor failed to close. Never release a session
        // after skipping cleanup of the rest of its batch.
        if (!retainFiles && session.root) await rm(session.root, { recursive: true, force: true });
        const failure = closed.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      } finally {
        sessions.delete(session.id);
        const owner = owners.get(session.sender);
        owner?.owned.delete(session);
        if (owner && owner.owned.size === 0) {
          session.sender.removeListener("destroyed", owner.stop);
          session.sender.removeListener("render-process-gone", owner.stop);
          session.sender.removeListener("did-start-navigation", owner.navigate);
          owners.delete(session.sender);
        }
        session.release();
      }
    })();
    return session.cleanup;
  }

  function ownedSession(event, request) {
    const session = sessions.get(request?.id);
    if (!session || session.sender !== event.sender
      || session.processId !== event.senderFrame?.processId
      || session.routingId !== event.senderFrame?.routingId) {
      throw new Error("File import is unavailable for this sender.");
    }
    return session;
  }

  ipcMain.handle("file-import:begin", async (event, request) => {
    let session;
    try {
      if (!event.sender || event.sender.isDestroyed() || !event.senderFrame) throw new Error("File import sender is unavailable.");
      const files = request?.files;
      const purpose = request?.purpose;
      if (!Array.isArray(files) || files.length === 0 || files.length > 32
        || !["attachments", "ppt-pro"].includes(purpose)
        || (purpose === "ppt-pro" && (files.length !== 1 || !["reference", "source", "template"].includes(request.kind)))) {
        throw new Error("Invalid file import request.");
      }
      const descriptors = files.map((file) => {
        if (!file || !Number.isSafeInteger(file.size) || file.size < 0
          || typeof file.name !== "string" || file.name.length > 4096
          || typeof file.mimeType !== "string" || file.mimeType.length > 256) throw new Error("Invalid file metadata.");
        const name = safeArtifactName(file.name) || (file.mimeType.startsWith("image/") ? "pasted-image.png" : "pasted-file");
        if (name === "." || name === "..") throw new Error("Invalid file name.");
        return { name, size: file.size, mimeType: file.mimeType, received: 0, handle: null,
          digest: purpose === "ppt-pro" ? createHash("sha256") : null };
      });
      // Business format rules stay with the PPT owner and run before any disk writes.
      if (purpose === "ppt-pro") validatePptPro({ ...descriptors[0], kind: request.kind });
      if (sessions.size >= maxSessions) throw new Error("File import is busy. Retry when current imports finish.");
      let release;
      const finished = new Promise((resolve) => { release = resolve; });
      let admitted, rejected;
      const admission = new Promise((resolve, reject) => { admitted = resolve; rejected = reject; });
      session = {
        id: randomUUID(), sender: event.sender, processId: event.senderFrame.processId,
        routingId: event.senderFrame.routingId, purpose, kind: purpose === "ppt-pro" ? request.kind : undefined,
        files: descriptors, release, operation: Promise.resolve(), closed: false, busy: true,
      };
      sessions.set(session.id, session);
      watch(session);
      // Keep update/install accounting active between chunks, not just during each write.
      Promise.resolve().then(() => runHostFileWriter("file-import:session", async () => {
        admitted();
        await finished;
      })).catch(rejected);
      session.operation = (async () => {
        await admission;
        if (session.closed) throw new Error("File import was cancelled.");
        const root = path.join(tempRoot(), "Catalyst", "file-imports");
        await mkdir(root, { recursive: true });
        session.root = await mkdtemp(path.join(root, "import-"));
        for (const [index, file] of descriptors.entries()) {
          if (session.closed) throw new Error("File import was cancelled.");
          const directory = path.join(session.root, String(index));
          await mkdir(directory, { mode: 0o700 });
          file.path = path.join(directory, file.name);
        }
      })();
      await session.operation;
      if (session.closed) throw new Error("File import was cancelled.");
      session.busy = false;
      refresh(session);
      return { id: session.id, chunkBytes: FILE_IMPORT_CHUNK_BYTES };
    } catch (error) {
      if (session) await dispose(session);
      return fail(error);
    }
  });

  async function operate(event, request, operation, complete = false) {
    let session;
    try {
      session = ownedSession(event, request);
      if (session.closed || session.busy || session.ready) return fail(new Error("File import is busy or closed."));
      session.busy = true;
      clearTimeout(session.timer);
      session.operation = Promise.resolve().then(() => operation(session));
      const result = await session.operation;
      if (session.closed) throw new Error("File import was cancelled.");
      if (complete && session.purpose === "ppt-pro") await dispose(session);
      else {
        // A completed attachment is still staging until its caller accepts it into
        // a draft. Abort/navigation/timeout may reclaim only this unaccepted phase.
        session.ready = complete;
        session.busy = false;
        refresh(session);
      }
      return result;
    } catch (error) {
      if (session) await dispose(session);
      return fail(error);
    }
  }

  ipcMain.handle("file-import:append", (event, request) => operate(event, request, async (session) => {
    const file = Number.isInteger(request?.index) ? session.files[request.index] : null;
    const encoded = request?.contentBase64;
    if (!file || request.offset !== file.received || typeof encoded !== "string"
      || !validArtifactBase64(encoded, FILE_IMPORT_CHUNK_BYTES)) throw new Error("Invalid file chunk.");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length === 0 || bytes.length > file.size - file.received) throw new Error("File chunk exceeds declared size.");
    if (!file.handle) file.handle = await open(file.path, "wx", 0o600);
    let written = 0;
    while (written < bytes.length) {
      const result = await file.handle.write(bytes, written, bytes.length - written, file.received + written);
      if (result.bytesWritten === 0) throw new Error("Unable to write file chunk.");
      written += result.bytesWritten;
    }
    file.received += written;
    file.digest?.update(bytes);
    // Normal imports stream one file at a time: do not hold the whole batch's
    // descriptors open while later files are still crossing IPC.
    if (file.received === file.size) { await file.handle.close(); file.handle = null; }
    return { received: file.received };
  }));

  ipcMain.handle("file-import:complete", (event, request) => operate(event, request, async (session) => {
    for (const file of session.files) {
      if (file.received !== file.size) throw new Error("File import is incomplete.");
      file.handle = await open(file.path, file.size === 0 ? "wx" : "r", 0o600);
      const metadata = await file.handle.stat();
      if (!metadata.isFile() || metadata.size !== file.size) throw new Error("Imported file changed before completion.");
      await file.handle.close();
      file.handle = null;
      if (file.digest) { file.sha256 = file.digest.digest("hex"); file.digest = null; }
    }
    const result = session.purpose === "attachments"
      ? await consumeAttachments(session.files)
      : await consumePptPro(session.files[0], session.kind);
    if (!result || result.status === "failed"
      || (session.purpose === "attachments" && (!Array.isArray(result) || result.length !== session.files.length))) {
      throw new Error("Imported files could not be accepted.");
    }
    return result;
  }, true));

  ipcMain.handle("file-import:abort", async (event, request) => {
    try {
      // An already completed/aborted session needs no cleanup. IDs are unguessable and
      // a live session must still belong to this frame before any file can be removed.
      if (!sessions.has(request?.id)) return { status: "aborted" };
      await dispose(ownedSession(event, request));
      return { status: "aborted" };
    } catch (error) { return fail(error); }
  });
  ipcMain.handle("file-import:retain", async (event, request) => {
    try {
      const session = ownedSession(event, request);
      if (!session.ready || session.closed || session.busy) throw new Error("File import is not ready.");
      await dispose(session, true);
      return { status: "retained" };
    } catch (error) { return fail(error); }
  });
  return { dispose: () => Promise.all([...sessions.values()].map((session) => dispose(session))) };
}
