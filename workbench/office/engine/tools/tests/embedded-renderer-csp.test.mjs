import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const officeRenderers = ['docs', 'sheets', 'slides', 'pdf']
const forbiddenLoopbackSources = [
  'http://127.0.0.1:*',
  'ws://127.0.0.1:*',
  'http://localhost:*',
  'ws://localhost:*',
]

test('embedded Office renderers require no loopback gateway capability', async () => {
  for (const application of officeRenderers) {
    const html = await readFile(
      path.join(repositoryRoot, 'apps', application, 'src', 'renderer', 'index.html'),
      'utf8',
    )
    const policy = html.match(/content="([^"]*connect-src[^"]*)"/)?.[1]
    assert.ok(policy, `${application} renderer must declare connect-src`)
    for (const source of forbiddenLoopbackSources) {
      assert.doesNotMatch(
        policy,
        new RegExp(`(?:^|\\s)${source.replaceAll('.', '\\.').replace('*', '\\*')}(?:\\s|$)`),
      )
    }
  }
})
