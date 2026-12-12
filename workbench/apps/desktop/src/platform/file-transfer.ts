// Boundary: synchronous extraction of browser drop/paste files, independent of MIME or extension.
// Consume inside the event handler: the browser clears the transfer store after the event.
interface FileTransfer {
  files?: ArrayLike<File>;
  items?: ArrayLike<Pick<DataTransferItem, "kind" | "getAsFile">>;
  types?: ArrayLike<string>;
}

export function hasFileTransfer(transfer: FileTransfer): boolean {
  return Array.from(transfer.types ?? []).includes("Files")
    || (transfer.files?.length ?? 0) > 0
    || Array.from(transfer.items ?? []).some((item) => item.kind === "file");
}

export function transferredFiles(transfer: FileTransfer): File[] {
  const files = Array.from(transfer.files ?? []);
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  // Some sources expose only part of the selection in files. Prefer the fuller
  // representation, without concatenating and duplicating the same selection.
  if (files.length > 0 && items.length <= files.length) return files;
  const itemFiles = items
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return itemFiles.length > files.length ? itemFiles : files;
}
