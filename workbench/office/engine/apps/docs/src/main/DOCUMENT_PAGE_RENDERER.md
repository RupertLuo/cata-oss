# Standalone document page renderer

`doc_to_image` is a path-based operation. It intentionally bypasses `DocsKernel`, an open
`file_id`, and the per-session revision journal. The caller starts the Cata Docs Electron
application once for each request and supervises that process.

## Process contract (protocol version 1)

Start the packaged Docs executable with `--cata-doc-render`. The built development entry can
be invoked equivalently as:

```text
ELECTRON_RUN_AS_NODE=1 electron.exe <absolute-path-to-out/main/index.js> --cata-doc-render
```

The public process is a Node-mode supervisor. One random `cata-doc-render-request-*` directory owns
the private Electron profile and worker page output for the request. The supervisor starts one
absolute 120-second deadline before stdin/bootstrap, starts one private Electron worker, waits for
complete worker exit, validates and pins the worker output, prepares final publication, flushes the
public response, and settles the publication transaction within that lifecycle. Writer rejection is
pre-commit and rolls back the prepared publication. Writer resolution is the external success
commit point: publication then commits unconditionally and a deadline crossed during the in-flight
write cannot revoke an already visible success response. P20B must set `ELECTRON_RUN_AS_NODE=1` for
the public process; the supervisor removes it from the private worker environment.

The supervisor intentionally does not abandon or internally time out a success write that Node
cannot cancel. P20B remains the outer process supervisor. It must bound the public process lifetime,
use a fresh request-owned `output_dir`, and remove that whole caller-owned directory after abnormal
termination. This covers a pipe that never settles and the inherently ambiguous case where the OS
terminates a process while a success response is in flight; the standalone process cannot make a
filesystem transaction and a byte stream atomically commit together.

On deadline, worker-stdout overflow, or a worker that never closes, Windows cleanup targets only the
direct spawned worker PID and its descendants. Before every PID-targeted command it checks both the
actual child close outcome and the original `ChildProcess` handle. If still live, it requests
`taskkill /PID <pid> /T`, waits for actual close during a grace window, rechecks the same handle, and
only then permits bounded `/PID <pid> /T /F`. Command errors are retained in diagnostics; an
unsettled close is a cleanup failure. It never matches process names or command lines and never
targets a PID after the original process handle reports dead. On non-Windows platforms the
worker is a detached process-group leader, so the same state machine signals `-pid` with `SIGTERM`
then `SIGKILL` only after grace expires. If actual close cannot be confirmed, the supervisor leaves
the request root untouched and reports its exact JSON-quoted path plus filesystem device/inode
identity to stderr for P20B's outer recovery; it never quarantines or deletes a possibly live
worker's profile or output. Once the process tree is reaped, the supervisor atomically
renames its request root to a fresh undisclosed quarantine sibling, verifies the recorded directory
identity after the rename, and only then removes that isolated tree recursively. A replacement
present before the rename or at the post-rename identity gate fails closed and is not deleted. The
quarantine name is generated only after the exact worker tree is gone, contains 128 random bits, and
is never disclosed to the worker.

This is a same-user trust boundary, not a Windows handle-relative deletion guarantee. Node's Windows
filesystem API does not expose `unlinkat`-style directory-handle traversal and opens handles with
delete sharing, so a malicious process running as the same OS user can enumerate the temporary
directory and race later pathname syscalls. Such a process can already modify that user's ordinary
files and is outside this command's threat model. A future stronger guarantee requires a reusable
project-owned native handle-relative deletion helper; extra pathname `lstat` checks do not provide
one. The request root still keeps the worker's Electron `userData` isolated from ordinary
application data.

Write exactly one UTF-8 JSON object to stdin, then close stdin:

```json
{
  "protocol_version": 1,
  "file_path": "/absolute/input.docx",
  "output_dir": "/absolute/pages"
}
```

`file_path` is required. `output_dir` is optional; omitting it allocates a unique directory
below the OS temporary directory. Both paths must be absolute. Unknown request properties are
rejected.

On Windows, GUI-subsystem stdin redirection is not dependable in every launcher. P20B may pass
the same UTF-8 request as canonical unpadded base64url in the single argument
`--cata-doc-render-request-base64=<payload>`. The payload is bounded to 1 MiB after decoding.
When that argument is present it takes precedence over stdin.
If the absolute deadline expires while stdin is still open, the supervisor pauses the reader and
removes its listeners before returning the closed `render_timeout` result.

Stdout contains exactly one compact JSON response followed by `\n`. Electron may emit native
leading whitespace before application code starts, so the supervisor must trim outer
whitespace, parse exactly one JSON value, and reject trailing non-whitespace. Diagnostics are
stderr-only.

Success:

```json
{ "protocol_version": 1, "images": ["/absolute/pages/page-1.png"], "count": 1 }
```

Failure:

```json
{ "protocol_version": 1, "error": { "code": "invalid_arguments", "message": "..." } }
```

The closed error-code set is:

- `invalid_arguments`
- `unsupported_format`
- `legacy_doc_converter_unavailable`
- `render_timeout`
- `renderer_crash`
- `malformed_capture`
- `output_collision`

Exit status is `0` for success, `2` for `invalid_arguments`, and `1` for every other failure.
The caller must also treat abnormal process termination, timeout, unparsable stdout, schema
mismatch, missing images, or `count !== images.length` as a failed request.

The hidden window uses an isolated nonpersistent Electron partition and the normal navigation
guard. Rendering waits for the existing Cata pagination preview, fonts, images, and stable page
geometry, then captures each paper rectangle at device scale factor 1. Output is staged under
request-owned names and published as sequential absolute `page-N.png` paths using exclusive
same-volume hard links. Existing renderer-owned names or an active output lock are collisions;
unrelated files are never overwritten or recursively removed.

Compressed `.docx` input is capped at 64 MiB before any content-sized allocation. The worker opens
the source, matches pre-open and pinned `dev/ino/size/mtimeNs/ctimeNs`, allocates exactly the bounded
pinned size, reads it positionally, probes EOF, and rechecks the complete identity. Its copied
`input.docx` lives in a request-owned snapshot directory. Cleanup first moves that directory to a
random quarantine sibling, verifies both directory and file identities, unlinks only the matching
regular `input.docx`, and removes only the matching empty directory; pathname replacements are
preserved.

The worker allows at most 128 pages, 8,192 pixels per dimension, 25,000,000 pixels per page,
250,000,000 pixels in aggregate, 32 MiB per PNG, and 256 MiB of PNG bytes in aggregate. The
supervisor reopens worker PNGs sequentially through identity-pinned regular-file handles, enforces
the byte budgets from the pinned size, reads exactly that bounded length, probes EOF, and rejects
reparse entries, replacements, or mutation before/during the read.

Hidden-window readiness uses an explicit pagination-measurement/React-commit barrier. Frame waits
prefer `requestAnimationFrame` but have a short timer fallback because Chromium may suspend frames
for an invisible window. On timeout, stderr receives one bounded diagnostic containing only phase,
frame counts, and component hashes; document text and image URLs are never included.

Legacy `.doc` input is recognized but cannot be sent to the OOXML renderer. Until a verified
project-owned converter is integrated, it deterministically returns
`legacy_doc_converter_unavailable`.
