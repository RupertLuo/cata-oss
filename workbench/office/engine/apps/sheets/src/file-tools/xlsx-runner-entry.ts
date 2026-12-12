import { runCli } from './xlsx-runner'

void runCli(process.argv.slice(2)).then((result) => {
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exitCode = result.ok ? 0 : 1
})
