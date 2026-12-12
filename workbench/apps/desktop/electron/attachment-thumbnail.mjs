import path from "node:path";

const IMAGE_EXTENSIONS = new Set([
  ".bmp",
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);

export function createAttachmentThumbnailReader({
  createThumbnail,
  lstat,
  maxDimension = 512,
  maxEntries = 64,
  realpath,
}) {
  const cache = new Map();

  return async function readAttachmentThumbnail(requestedPath) {
    if (!path.isAbsolute(requestedPath)) {
      throw new Error("attachment path must be absolute");
    }
    const metadata = await lstat(requestedPath);
    if (metadata.isSymbolicLink()) {
      throw new Error("attachment symlinks are not allowed");
    }
    if (!metadata.isFile()) {
      throw new Error("attachment must be a regular file");
    }
    const canonical = await realpath(requestedPath);
    if (!IMAGE_EXTENSIONS.has(path.extname(canonical).toLowerCase())) {
      throw new Error("attachment must be an image");
    }

    const fingerprint = `${metadata.size}:${metadata.mtimeMs}`;
    const cached = cache.get(canonical);
    if (cached?.fingerprint === fingerprint) {
      cache.delete(canonical);
      cache.set(canonical, cached);
      return cached.value;
    }

    const thumbnail = await createThumbnail(canonical, {
      height: maxDimension,
      width: maxDimension,
    });
    if (!thumbnail
      || typeof thumbnail.previewUrl !== "string"
      || !thumbnail.previewUrl.startsWith("data:image/")
      || !Number.isFinite(thumbnail.width)
      || !Number.isFinite(thumbnail.height)
      || thumbnail.width <= 0
      || thumbnail.height <= 0) {
      throw new Error("image thumbnail could not be decoded");
    }
    const value = {
      height: thumbnail.height,
      modifiedAtMs: metadata.mtimeMs,
      name: path.basename(canonical),
      path: canonical,
      previewUrl: thumbnail.previewUrl,
      width: thumbnail.width,
    };
    cache.delete(canonical);
    cache.set(canonical, { fingerprint, value });
    while (cache.size > Math.max(1, maxEntries)) {
      cache.delete(cache.keys().next().value);
    }
    return value;
  };
}
