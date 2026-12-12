import { delimiter, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { filterComponentFiles } from './format-changed-paths.mjs'

const args = process.argv.slice(2)
const mode = args.shift()

if (mode !== '--check' && mode !== '--write') {
  console.error('Usage: node tools/format-changed.mjs <--check|--write> [--base <git-ref>]')
  process.exit(2)
}

let baseRef = process.env.FORMAT_BASE_REF || ''
let baseFromArg = false
if (args[0] === '--base') {
  args.shift()
  baseRef = args.shift() || ''
  baseFromArg = true
}
// The all-zero id means "no previous commit" (the first push of a branch or
// repo); there is nothing to diff against, so only working-tree changes are checked.
if (/^0+$/.test(baseRef)) baseRef = ''
if (args.length > 0) {
  console.error(`Unexpected argument: ${args[0]}`)
  process.exit(2)
}

let gitWorkingDirectory
function git(commandArgs, { allowFailure = false } = {}) {
  const result = spawnSync('git', commandArgs, {
    cwd: gitWorkingDirectory,
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0 && !allowFailure) {
    if (result.stderr.length > 0) process.stderr.write(result.stderr)
    process.exit(result.status ?? 1)
  }
  return result
}

const repoRoot = git(['rev-parse', '--show-toplevel']).stdout.toString().trim()
gitWorkingDirectory = repoRoot
const officeRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const files = new Set()

function addNullSeparated(output) {
  for (const file of filterComponentFiles(repoRoot, officeRoot, output.toString().split('\0'))) {
    files.add(file)
  }
}

if (baseRef) {
  const verification = git(['rev-parse', '--verify', `${baseRef}^{commit}`], {
    allowFailure: true,
  })
  if (verification.status !== 0) {
    // An explicit --base must resolve; a CI-provided ref may legitimately be
    // gone (force-pushed/rewritten history), where no diff base exists and
    // only working-tree changes can be checked.
    if (baseFromArg) {
      console.error(`Formatting base is not a commit available in this checkout: ${baseRef}`)
      process.exit(2)
    }
    console.warn(
      `Formatting base ${baseRef} is not available in this checkout (rewritten history?); ` +
        'checking working-tree changes only.',
    )
  } else {
    addNullSeparated(
      git(['diff', '--name-only', '--diff-filter=ACMRT', '-z', `${baseRef}...HEAD`]).stdout,
    )
  }
}

addNullSeparated(git(['diff', '--name-only', '--diff-filter=ACMRT', '-z']).stdout)
addNullSeparated(git(['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z']).stdout)
addNullSeparated(git(['ls-files', '--others', '--exclude-standard', '-z']).stdout)

const changedFiles = [...files].sort()
if (changedFiles.length === 0) {
  console.log('No changed files to format.')
  process.exit(0)
}

const prettierCli = join(officeRoot, 'node_modules', 'prettier', 'bin', 'prettier.cjs')
const prettierMode = mode === '--write' ? '--write' : '--check'
const result = spawnSync(
  process.execPath,
  [prettierCli, prettierMode, '--ignore-unknown', '--', ...changedFiles],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${join(officeRoot, 'node_modules', '.bin')}${delimiter}${process.env.PATH}`,
    },
  },
)

if (result.error) {
  console.error(`Unable to run Prettier: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
