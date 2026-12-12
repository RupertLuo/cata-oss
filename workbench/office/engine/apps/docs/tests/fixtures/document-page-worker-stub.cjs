const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const mode = process.argv
  .find((argument) => argument.startsWith('--stub='))
  ?.slice('--stub='.length)
if (mode === 'hung-tree' || mode === 'oversized-hang') {
  const encodedPidFile = process.argv
    .find((argument) => argument.startsWith('--stub-pid-file-base64='))
    ?.slice('--stub-pid-file-base64='.length)
  const pidFile = Buffer.from(encodedPidFile, 'base64url').toString('utf8')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  fs.writeFileSync(pidFile, JSON.stringify({ root: process.pid, child: child.pid }))
  if (mode === 'oversized-hang') process.stdout.write('x'.repeat(1024 * 1024 + 1))
  setInterval(() => {}, 1000)
  return
}
if (mode === 'no-output') process.exit(0)
if (mode === 'noise') process.stdout.write('native-noise\n')
if (mode === 'oversized') process.stdout.write('x'.repeat(1024 * 1024 + 1))
else if (mode === 'exit-mismatch') {
  process.stdout.write(
    `${JSON.stringify({ protocol_version: 1, error: { code: 'renderer_crash', message: 'failed' } })}\n`,
  )
  process.exit(0)
} else {
  const encoded = process.argv
    .find((argument) => argument.startsWith('--cata-doc-render-request-base64='))
    ?.slice('--cata-doc-render-request-base64='.length)
  const request = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  const image = path.join(request.output_dir, 'page-1.png')
  fs.writeFileSync(
    image,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  process.stdout.write(`${JSON.stringify({ protocol_version: 1, images: [image], count: 1 })}\n`)
}
