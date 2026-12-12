const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

const ALLOWED_SANDBOX_REQUIRES = new Set(['electron'])

function assertSandboxPreloadBundle(filePath, label = 'Sandboxed preload bundle') {
  const source = readFileSync(filePath, 'utf8')
  const requiredModules = [...source.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)].map(
    ([, , specifier]) => specifier,
  )
  const unsupported = [...new Set(requiredModules)].filter(
    (specifier) => !ALLOWED_SANDBOX_REQUIRES.has(specifier),
  )

  if (unsupported.length > 0) {
    throw new Error(
      `${label} contains unsupported require(s): ${unsupported.join(', ')}`,
    )
  }
}

if (require.main === module) {
  const bundlePath = process.argv[2]
  if (!bundlePath) {
    throw new Error('Usage: node tools/check-sandbox-preload-bundle.cjs <preload-bundle>')
  }

  assertSandboxPreloadBundle(resolve(process.cwd(), bundlePath))
  console.log('Sandbox preload bundle check passed.')
}

module.exports = { assertSandboxPreloadBundle }
