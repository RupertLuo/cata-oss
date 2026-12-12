import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'

import {
  documentPageRenderRequestFromArgv,
  documentPageRendererEntryInternals,
  documentRendererRuntimeConfig,
  finishDocumentPageRendererProcess,
  holdDocumentPageRendererLifecycle,
  isDocumentPageRenderMode,
  runDocumentPageRendererBootstrap,
  runDocumentPageRendererSupervisor,
} from '../src/main/document-page-renderer-entry'
import { prepareRenderedDocumentPagePublication } from '../src/main/document-page-renderer'

describe('document page renderer process entry', () => {
  const execFileAsync = promisify(execFile)
  // Windows process startup can be delayed while Vitest runs the full file set in
  // parallel. These tests need to reach their deliberately blocked I/O seams
  // before the supervisor deadline; short unit-only deadline tests remain unchanged.
  const realWorkerDeadlineMs = process.platform === 'win32' ? 5_000 : 750
  const realWorkerTestTimeoutMs = process.platform === 'win32' ? 12_000 : 6_000
  const realWorkerSeamTimeoutMs = process.platform === 'win32' ? 10_000 : 3_000

  const supervisorArgv = (entry: string, output: string, extra: string[] = []) => {
    const request = Buffer.from(
      JSON.stringify({
        protocol_version: 1,
        file_path: join(process.cwd(), 'input.docx'),
        output_dir: output,
      }),
    ).toString('base64url')
    return [
      process.execPath,
      entry,
      '--cata-doc-render',
      `--cata-doc-render-request-base64=${request}`,
      ...extra,
    ]
  }

  const delay = (milliseconds: number) =>
    new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds))

  const waitForAbortSignal = (
    signal: AbortSignal | undefined,
    guardMs: number,
    description: string,
  ) => {
    if (signal === undefined) return Promise.reject(new Error(`${description} has no AbortSignal`))
    if (signal.aborted) return Promise.resolve()
    return new Promise<void>((resolveAbort, rejectAbort) => {
      const onAbort = () => {
        clearTimeout(guard)
        resolveAbort()
      }
      const guard = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        rejectAbort(new Error(`${description} did not abort within ${guardMs}ms`))
      }, guardMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const deferred = <T = void>() => {
    let resolvePromise!: (value: T | PromiseLike<T>) => void
    let rejectPromise!: (reason?: unknown) => void
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    return { promise, resolve: resolvePromise, reject: rejectPromise }
  }

  it('recognizes only the explicit one-shot process switch', () => {
    expect(isDocumentPageRenderMode(['electron', 'app', '--cata-doc-render'])).toBe(true)
    expect(isDocumentPageRenderMode(['electron', 'app', '--cata-doc-render-extra'])).toBe(false)
    expect(isDocumentPageRenderMode(['electron', 'app', 'input.docx'])).toBe(false)
  })

  it('binds the hidden Electron worker to packaged Docs assets', () => {
    const runtime = documentRendererRuntimeConfig(join('C:', 'runtime', 'document-renderer'))

    expect(runtime.preloadPath).toMatch(/[\\/]preload[\\/]doc\.js$/)
    expect(runtime.rendererFile).toMatch(/[\\/]static[\\/]doc[\\/]index\.html$/)
  })

  it('decodes the deterministic base64url JSON request argument used by Windows supervisors', () => {
    const json = '{"protocol_version":1,"file_path":"C:\\\\input.docx"}'
    const encoded = Buffer.from(json, 'utf8').toString('base64url')
    expect(
      documentPageRenderRequestFromArgv([
        'electron',
        'app',
        '--cata-doc-render',
        `--cata-doc-render-request-base64=${encoded}`,
      ]),
    ).toBe(json)
    expect(
      documentPageRenderRequestFromArgv(['electron', 'app', '--cata-doc-render']),
    ).toBeUndefined()
    expect(() =>
      documentPageRenderRequestFromArgv([
        'electron',
        'app',
        '--cata-doc-render-request-base64=not valid!',
      ]),
    ).toThrow('base64url')
    expect(() =>
      documentPageRenderRequestFromArgv([
        'electron',
        'app',
        `--cata-doc-render-request-base64=${Buffer.alloc(1024 * 1024 + 1).toString('base64url')}`,
      ]),
    ).toThrow('1 MiB')
  })

  it('branches into render mode before ordinary standalone startup', async () => {
    const source = await readFile(join(__dirname, '../src/main/index.ts'), 'utf8')
    expect(source).toContain('isDocumentPageRenderMode(process.argv)')
    expect(source.indexOf('startDocumentPageRendererProcess()')).toBeLessThan(
      source.indexOf('startDocsStandalone()'),
    )
  })

  it('holds the Electron lifecycle after the hidden renderer closes so publication can finish', () => {
    const on = vi.fn()
    holdDocumentPageRendererLifecycle({ on })
    expect(on).toHaveBeenCalledWith('window-all-closed', expect.any(Function))
    const listener = on.mock.calls[0][1]
    expect(listener()).toBeUndefined()
  })

  it('exits nonzero even when stdout flush fails', async () => {
    const exit = vi.fn()
    const report = vi.fn()

    await finishDocumentPageRendererProcess(
      '{"protocol_version":1}\n',
      0,
      { exit },
      async () => Promise.reject(new Error('broken pipe')),
      report,
    )

    expect(exit).toHaveBeenCalledWith(1)
    expect(report).toHaveBeenCalledWith(expect.stringContaining('broken pipe'))
  })

  it('returns one crash envelope and exits when setup fails before execution', async () => {
    const stdout: string[] = []
    const execute = vi.fn()
    const app = {
      commandLine: {
        appendSwitch: vi.fn(() => {
          throw new Error('setup unavailable')
        }),
      },
      on: vi.fn(),
      setPath: vi.fn(),
      exit: vi.fn(),
    }

    await runDocumentPageRendererBootstrap(
      app,
      join(process.cwd(), 'profile'),
      execute,
      async (value) => {
        stdout.push(value)
      },
      vi.fn(),
    )

    expect(execute).not.toHaveBeenCalled()
    expect(app.exit).toHaveBeenCalledWith(1)
    expect(stdout).toHaveLength(1)
    expect(JSON.parse(stdout[0])).toEqual({
      protocol_version: 1,
      error: { code: 'renderer_crash', message: 'document renderer process failed' },
    })
  })

  it('publishes worker stdout only after the owned profile is removed', async () => {
    const requestRoot = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-'))
    const output = join(tmpdir(), `cata-doc-render-supervisor-test-${Date.now()}-${Math.random()}`)
    const stdout: string[] = []
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')

    const code = await runDocumentPageRendererSupervisor(
      supervisorArgv(entry, output),
      process.execPath,
      async (value) => {
        expect(await lstat(requestRoot).catch(() => null)).toBeNull()
        stdout.push(value)
      },
      { createRequestRoot: async () => requestRoot },
    )

    expect(code).toBe(0)
    expect(stdout).toHaveLength(1)
    expect(JSON.parse(stdout[0])).toMatchObject({ protocol_version: 1, count: 1 })
    expect((await lstat(join(output, 'page-1.png'))).isFile()).toBe(true)
    await rm(output, { recursive: true })
  })

  it('replaces a worker success with one crash envelope when profile cleanup fails', async () => {
    const requestRoot = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-'))
    let quarantine = ''
    const output = join(tmpdir(), `cata-doc-render-supervisor-test-${Date.now()}-${Math.random()}`)
    const stdout: string[] = []
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')

    const code = await runDocumentPageRendererSupervisor(
      supervisorArgv(entry, output),
      process.execPath,
      async (value) => {
        stdout.push(value)
      },
      {
        createRequestRoot: async () => requestRoot,
        quarantineDependencies: {
          afterRename: async (path) => {
            quarantine = path
          },
          remove: async () => Promise.reject(new Error('cleanup failed')),
        },
      },
    )

    await rm(quarantine, { recursive: true, force: true })
    expect(await lstat(output).catch(() => null)).toBeNull()
    expect(code).toBe(1)
    expect(stdout).toHaveLength(1)
    expect(JSON.parse(stdout[0])).toEqual({
      protocol_version: 1,
      error: { code: 'renderer_crash', message: 'document renderer process failed' },
    })
  })

  it('rolls back final publication when the public stdout flush fails', async () => {
    const requestRoot = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-'))
    const output = join(tmpdir(), `cata-doc-render-supervisor-test-${Date.now()}-${Math.random()}`)
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')

    const code = await runDocumentPageRendererSupervisor(
      supervisorArgv(entry, output),
      process.execPath,
      async () => Promise.reject(new Error('broken public pipe')),
      { createRequestRoot: async () => requestRoot },
    )

    expect(code).toBe(1)
    expect(await lstat(output).catch(() => null)).toBeNull()
    expect(await lstat(requestRoot).catch(() => null)).toBeNull()
  })

  it('stops a never-closed stdin reader when the absolute deadline aborts', async () => {
    const input = new PassThrough()
    const abort = new AbortController()
    const reading = documentPageRendererEntryInternals.readBoundedStdin(input, abort.signal)
    input.write('{"protocol_version":1')

    abort.abort(new Error('deadline'))

    await expect(reading).rejects.toThrow('deadline')
    expect(input.listenerCount('data')).toBe(0)
    expect(input.listenerCount('end')).toBe(0)
    expect(input.listenerCount('error')).toBe(0)
    expect(input.readableFlowing).toBe(false)
    input.destroy()
  })

  it('registers and quarantines a request root that resolves after the deadline', async () => {
    const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-late-root-test-'))
    const requestRoot = join(harness, 'cata-doc-render-request-late')
    const output = join(harness, 'output')
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
    const stdout: string[] = []
    const started = Date.now()
    try {
      const code = await runDocumentPageRendererSupervisor(
        supervisorArgv(entry, output),
        process.execPath,
        async (value) => {
          stdout.push(value)
        },
        {
          deadlineMs: 20,
          createRequestRoot: async () => {
            await delay(60)
            await mkdir(requestRoot)
            return requestRoot
          },
        },
      )

      expect(Date.now() - started).toBeGreaterThanOrEqual(50)
      expect(code).toBe(1)
      expect(JSON.parse(stdout[0]).error.code).toBe('render_timeout')
      expect(await lstat(requestRoot).catch(() => null)).toBeNull()
    } finally {
      await rm(harness, { recursive: true, force: true })
    }
  })

  it(
    'keeps publication prepared while stdout is pending and rolls back only when it rejects',
    async () => {
      const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-stdout-test-'))
      const requestRoot = join(harness, 'cata-doc-render-request-stdout')
      const output = join(harness, 'output')
      const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
      const writerStarted = deferred<{ value: string; signal?: AbortSignal }>()
      const writerResult = deferred<void>()
      let supervisorSettled = false
      try {
        const running = runDocumentPageRendererSupervisor(
          supervisorArgv(entry, output),
          process.execPath,
          async (value, signal) => {
            writerStarted.resolve({ value, signal })
            return writerResult.promise
          },
          {
            deadlineMs: realWorkerDeadlineMs,
            closeWaitMs: 100,
            createRequestRoot: async () => {
              await mkdir(requestRoot)
              return requestRoot
            },
          },
        ).finally(() => {
          supervisorSettled = true
        })
        const attempted = await writerStarted.promise
        const attemptedResponse = JSON.parse(attempted.value) as Record<string, unknown>
        expect(attemptedResponse.protocol_version).toBe(1)
        expect(attemptedResponse.images).toEqual([join(output, 'page-1.png')])
        expect(attemptedResponse).not.toHaveProperty('error')
        await waitForAbortSignal(
          attempted.signal,
          realWorkerSeamTimeoutMs,
          'pending public stdout write',
        )
        expect(supervisorSettled).toBe(false)
        expect((await lstat(join(output, 'page-1.png'))).isFile()).toBe(true)

        writerResult.reject(new Error('broken public pipe'))
        expect(await running).toBe(1)
        expect(await lstat(output).catch(() => null)).toBeNull()
        expect(await lstat(requestRoot).catch(() => null)).toBeNull()
      } finally {
        writerResult.reject(new Error('test cleanup'))
        await rm(harness, { recursive: true, force: true })
      }
    },
    realWorkerTestTimeoutMs,
  )

  it(
    'treats a delayed successful stdout write as authoritative after the deadline',
    async () => {
      const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-delayed-success-test-'))
      const requestRoot = join(harness, 'cata-doc-render-request-delayed-success')
      const output = join(harness, 'output')
      const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
      let written = ''
      const writeAfterDeadline = async (value: string, signal?: AbortSignal) => {
        await waitForAbortSignal(signal, realWorkerSeamTimeoutMs, 'delayed successful stdout write')
        written = value
      }
      try {
        await expect(writeAfterDeadline('', undefined)).rejects.toThrow('has no AbortSignal')
        const code = await runDocumentPageRendererSupervisor(
          supervisorArgv(entry, output),
          process.execPath,
          writeAfterDeadline,
          {
            deadlineMs: realWorkerDeadlineMs,
            createRequestRoot: async () => {
              await mkdir(requestRoot)
              return requestRoot
            },
          },
        )

        expect(code).toBe(0)
        expect(JSON.parse(written)).toMatchObject({ protocol_version: 1, count: 1 })
        expect((await lstat(join(output, 'page-1.png'))).isFile()).toBe(true)
      } finally {
        await rm(harness, { recursive: true, force: true })
      }
    },
    realWorkerTestTimeoutMs,
  )

  it('does not abandon a pending failure-envelope stdout write', async () => {
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
    const writerStarted = deferred<void>()
    const writerResult = deferred<void>()
    let settled = false
    const running = runDocumentPageRendererSupervisor(
      [process.execPath, entry, '--cata-doc-render', '--cata-doc-render-worker-token=private'],
      process.execPath,
      async () => {
        writerStarted.resolve()
        return writerResult.promise
      },
      { deadlineMs: 1_000, closeWaitMs: 50 },
    ).finally(() => {
      settled = true
    })

    await writerStarted.promise
    await delay(100)
    expect(settled).toBe(false)
    writerResult.resolve()
    expect(await running).toBe(1)
  })

  it(
    'commits unconditionally when publication settlement crosses the deadline after stdout success',
    async () => {
      const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-commit-crossing-test-'))
      const requestRoot = join(harness, 'cata-doc-render-request-commit-crossing')
      const output = join(harness, 'output')
      const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
      const commitStarted = deferred<void>()
      const releaseCommit = deferred<void>()
      let stdoutSignal: AbortSignal | undefined
      let rolledBack = false
      try {
        const running = runDocumentPageRendererSupervisor(
          supervisorArgv(entry, output),
          process.execPath,
          async (_value, signal) => {
            stdoutSignal = signal
          },
          {
            deadlineMs: realWorkerDeadlineMs,
            createRequestRoot: async () => {
              await mkdir(requestRoot)
              return requestRoot
            },
            preparePublication: async (request, pages) => {
              const publication = await prepareRenderedDocumentPagePublication(request, pages)
              return {
                response: publication.response,
                commit: async () => {
                  commitStarted.resolve()
                  await releaseCommit.promise
                  await publication.commit()
                },
                rollback: async () => {
                  rolledBack = true
                  await publication.rollback()
                },
              }
            },
          },
        )
        await Promise.race([
          commitStarted.promise,
          delay(realWorkerSeamTimeoutMs).then(() => {
            throw new Error('commit seam was not invoked')
          }),
        ])
        await waitForAbortSignal(
          stdoutSignal,
          realWorkerSeamTimeoutMs,
          'post-stdout publication commit',
        )
        releaseCommit.resolve()

        expect(await running).toBe(0)
        expect(rolledBack).toBe(false)
        expect((await lstat(join(output, 'page-1.png'))).isFile()).toBe(true)
      } finally {
        releaseCommit.resolve()
        await rm(harness, { recursive: true, force: true })
      }
    },
    realWorkerTestTimeoutMs,
  )

  it('does not flip visible success when post-write commit cleanup throws', async () => {
    const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-commit-error-test-'))
    const requestRoot = join(harness, 'cata-doc-render-request-commit-error')
    const output = join(harness, 'output')
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
    const written: string[] = []
    try {
      const code = await runDocumentPageRendererSupervisor(
        supervisorArgv(entry, output),
        process.execPath,
        async (value) => {
          written.push(value)
        },
        {
          createRequestRoot: async () => {
            await mkdir(requestRoot)
            return requestRoot
          },
          preparePublication: async (request, pages) => {
            const publication = await prepareRenderedDocumentPagePublication(request, pages)
            return {
              response: publication.response,
              commit: async () => {
                await publication.commit()
                throw new Error('post-write cleanup failed')
              },
              rollback: () => publication.rollback(),
            }
          },
        },
      )

      expect(code).toBe(0)
      expect(JSON.parse(written[0])).toMatchObject({ protocol_version: 1, count: 1 })
      expect((await lstat(join(output, 'page-1.png'))).isFile()).toBe(true)
    } finally {
      await rm(harness, { recursive: true, force: true })
    }
  })

  it.each([
    { deadlineMs: 0 },
    { deadlineMs: -1 },
    { deadlineMs: 2_147_483_648 },
    { deadlineMs: 100, terminationGraceMs: 0 },
    { deadlineMs: 100, closeWaitMs: -1 },
  ])('rejects invalid supervisor timing options: %j', async (options) => {
    await expect(
      runDocumentPageRendererSupervisor(
        ['node', 'entry'],
        process.execPath,
        async () => {},
        options,
      ),
    ).rejects.toThrow('positive integers')
  })

  it.each([
    ['hung-tree', 2_000, 'render_timeout', 'document renderer request timed out'],
    ['oversized-hang', 5_000, 'renderer_crash', 'document renderer process failed'],
  ])(
    'bounds the whole supervisor request and reaps an exact %s worker tree',
    async (mode, deadlineMs, errorCode, errorMessage) => {
      const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-hung-test-'))
      const pidFile = join(harness, 'pids.json')
      const output = join(harness, 'output')
      const requestRoot = join(harness, `cata-doc-render-request-${mode}`)
      const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
      const stdout: string[] = []
      const rendering = runDocumentPageRendererSupervisor(
        supervisorArgv(entry, output, [
          `--stub=${mode}`,
          `--stub-pid-file-base64=${Buffer.from(pidFile).toString('base64url')}`,
        ]),
        process.execPath,
        async (value) => {
          stdout.push(value)
        },
        {
          deadlineMs,
          terminationGraceMs: 25,
          closeWaitMs: 250,
          createRequestRoot: async () => {
            await mkdir(requestRoot)
            return requestRoot
          },
        },
      )
      let guard: ReturnType<typeof setTimeout> | undefined
      try {
        const code = await Promise.race([
          rendering,
          new Promise<never>((_resolve, reject) => {
            guard = setTimeout(() => reject(new Error('supervisor test guard expired')), 10_000)
          }),
        ])
        expect(code).toBe(1)
        expect(JSON.parse(stdout[0])).toEqual({
          protocol_version: 1,
          error: { code: errorCode, message: errorMessage },
        })
        const pids = JSON.parse(await readFile(pidFile, 'utf8')) as { root: number; child: number }
        const alive = (pid: number) => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        }
        expect(alive(pids.root)).toBe(false)
        expect(alive(pids.child)).toBe(false)
        expect(await lstat(requestRoot).catch(() => null)).toBeNull()
      } finally {
        if (guard) clearTimeout(guard)
        const pids = await readFile(pidFile, 'utf8')
          .then((value) => JSON.parse(value) as { root: number; child: number })
          .catch(() => null)
        if (pids) {
          try {
            process.kill(pids.root, 0)
            if (process.platform === 'win32')
              await execFileAsync('taskkill.exe', ['/PID', String(pids.root), '/T', '/F']).catch(
                () => {},
              )
            else process.kill(pids.root, 'SIGKILL')
          } catch {
            // The production supervisor already reaped it.
          }
          try {
            process.kill(pids.child, 0)
            if (process.platform === 'win32')
              await execFileAsync('taskkill.exe', ['/PID', String(pids.child), '/F']).catch(
                () => {},
              )
            else process.kill(pids.child, 'SIGKILL')
          } catch {
            // The production supervisor already reaped it.
          }
        }
        await rendering.catch(() => {})
        await rm(harness, { recursive: true, force: true })
      }
    },
    10_000,
  )

  it('retains the owned request root when worker-tree close cannot be confirmed', async () => {
    const harness = await mkdtemp(join(tmpdir(), 'cata-doc-render-unreaped-test-'))
    const pidFile = join(harness, 'pids.json')
    const output = join(harness, 'output')
    const requestRoot = join(harness, 'cata-doc-render-request-unreaped')
    const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')
    const reports: string[] = []
    const afterRename = vi.fn(async () => {})
    const remove = vi.fn(async () => {})
    let workerPid: number | undefined
    try {
      const code = await runDocumentPageRendererSupervisor(
        supervisorArgv(entry, output, [
          '--stub=hung-tree',
          `--stub-pid-file-base64=${Buffer.from(pidFile).toString('base64url')}`,
        ]),
        process.execPath,
        async () => {},
        {
          deadlineMs: 500,
          terminationGraceMs: 5,
          closeWaitMs: 5,
          createRequestRoot: async () => {
            await mkdir(requestRoot)
            return requestRoot
          },
          quarantineDependencies: { afterRename, remove },
          terminateWorkerTree: async (worker) => {
            workerPid = worker.pid
            throw new Error('close never confirmed')
          },
          report: (message) => reports.push(message),
        },
      )

      expect(code).toBe(1)
      expect(afterRename).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
      const retained = await lstat(requestRoot, { bigint: true })
      expect(retained.isDirectory()).toBe(true)
      expect(reports).toEqual([expect.stringContaining(JSON.stringify(requestRoot))])
      expect(reports[0]).toContain(`dev=${retained.dev} ino=${retained.ino}`)
    } finally {
      if (workerPid) {
        if (process.platform === 'win32') {
          await execFileAsync('taskkill.exe', ['/PID', String(workerPid), '/T', '/F']).catch(
            () => {},
          )
        } else {
          try {
            process.kill(-workerPid, 'SIGKILL')
          } catch {
            // The fixture may already have exited during test cleanup.
          }
        }
      }
      await rm(harness, { recursive: true, force: true })
    }
  }, 5_000)

  it('does not force-kill when the exact worker close settles during the graceful window', async () => {
    const close = deferred<number>()
    const taskkill = vi.fn(async (_pid: number, force: boolean) => {
      if (!force) close.resolve(1)
    })
    const worker = {
      pid: 43_210,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }

    await documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
      worker,
      close.promise,
      { terminationGraceMs: 10, closeWaitMs: 10 },
      { platform: 'win32', taskkill, isOriginalWorkerAlive: () => true },
    )

    expect(taskkill.mock.calls).toEqual([[43_210, false, 1_000]])
  })

  it('tracks spawn errors separately and settles worker close only on the close event', async () => {
    const worker = new EventEmitter()
    const failures: Error[] = []
    let closeSettled = false
    const close = documentPageRendererEntryInternals
      .trackSpawnedWorkerClose(worker, (error) => failures.push(error))
      .finally(() => {
        closeSettled = true
      })

    worker.emit('error', new Error('spawn failed before close'))
    await Promise.resolve()
    expect(failures.map(String)).toEqual(['Error: spawn failed before close'])
    expect(closeSettled).toBe(false)

    worker.emit('close', 7, null)
    expect(await close).toBe(7)
  })

  it('reports taskkill failure when the exact worker close remains unsettled', async () => {
    const taskkill = vi.fn(async () => Promise.reject(new Error('taskkill denied')))
    const worker = {
      pid: 43_211,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }

    await expect(
      documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
        worker,
        new Promise<number>(() => {}),
        { terminationGraceMs: 5, closeWaitMs: 5 },
        { platform: 'win32', taskkill, isOriginalWorkerAlive: () => true },
      ),
    ).rejects.toThrow('taskkill denied')
  })

  it('reports a taskkill command error without overriding a close that did settle', async () => {
    const close = deferred<number>()
    const report = vi.fn()
    const taskkill = vi.fn(async () => {
      close.resolve(1)
      throw new Error('grace command lost race')
    })
    const worker = {
      pid: 43_214,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }

    await expect(
      documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
        worker,
        close.promise,
        { terminationGraceMs: 5, closeWaitMs: 5 },
        { platform: 'win32', taskkill, isOriginalWorkerAlive: () => true, report },
      ),
    ).resolves.toBeUndefined()
    expect(report).toHaveBeenCalledWith(expect.stringContaining('grace command lost race'))
  })

  it('never force-targets a reused Windows PID after the original process handle is dead', async () => {
    const taskkill = vi.fn(async () => {})
    const worker = {
      pid: 43_212,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => false),
    }

    await expect(
      documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
        worker,
        new Promise<number>(() => {}),
        { terminationGraceMs: 5, closeWaitMs: 5 },
        { platform: 'win32', taskkill, isOriginalWorkerAlive: () => false },
      ),
    ).rejects.toThrow('close did not settle')
    expect(taskkill).not.toHaveBeenCalled()
  })

  it('does not target a Windows PID when close settled before termination starts', async () => {
    const taskkill = vi.fn(async () => {})
    const worker = {
      pid: 43_215,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }

    await documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
      worker,
      Promise.resolve(1),
      { terminationGraceMs: 5, closeWaitMs: 5 },
      { platform: 'win32', taskkill, isOriginalWorkerAlive: () => true },
    )

    expect(taskkill).not.toHaveBeenCalled()
  })

  it('terminates the detached POSIX worker group and forces it only after grace expires', async () => {
    const close = deferred<number>()
    const killProcessGroup = vi.fn((_groupPid: number, signal: NodeJS.Signals) => {
      if (signal === 'SIGKILL') close.resolve(1)
      return true
    })
    const worker = {
      pid: 43_213,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }

    await documentPageRendererEntryInternals.terminateSpawnedWorkerTree(
      worker,
      close.promise,
      { terminationGraceMs: 5, closeWaitMs: 10 },
      { platform: 'linux', killProcessGroup },
    )

    expect(killProcessGroup.mock.calls).toEqual([
      [-43_213, 'SIGTERM'],
      [-43_213, 'SIGKILL'],
    ])
  })

  it('configures one detached process group only on non-Windows platforms', () => {
    expect(documentPageRendererEntryInternals.workerSpawnIsolation('linux')).toEqual({
      detached: true,
    })
    expect(documentPageRendererEntryInternals.workerSpawnIsolation('win32')).toEqual({
      detached: false,
    })
  })

  it.each(['no-output', 'noise', 'oversized', 'exit-mismatch'])(
    'normalizes a %s worker protocol failure to one crash envelope',
    async (mode) => {
      const output = join(
        tmpdir(),
        `cata-doc-render-supervisor-test-${Date.now()}-${Math.random()}`,
      )
      const stdout: string[] = []
      const entry = join(__dirname, 'fixtures/document-page-worker-stub.cjs')

      const code = await runDocumentPageRendererSupervisor(
        supervisorArgv(entry, output, [`--stub=${mode}`]),
        process.execPath,
        async (value) => {
          stdout.push(value)
        },
      )

      expect(code).toBe(1)
      expect(stdout).toHaveLength(1)
      expect(JSON.parse(stdout[0])).toEqual({
        protocol_version: 1,
        error: { code: 'renderer_crash', message: 'document renderer process failed' },
      })
      expect(await lstat(output).catch(() => null)).toBeNull()
    },
  )

  it('rejects duplicate or unauthenticated private worker handoffs', async () => {
    const requestRoot = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-'))
    const profile = join(requestRoot, 'profile')
    await mkdir(profile)
    const encoded = Buffer.from(profile).toString('base64url')
    const token = 'a'.repeat(64)
    const profileArgument = `--cata-doc-render-worker-profile-base64=${encoded}`
    const tokenArgument = `--cata-doc-render-worker-token=${token}`

    expect(() =>
      documentPageRendererEntryInternals.workerProfileFromArgv(
        ['entry', profileArgument, profileArgument, tokenArgument],
        { CATA_DOC_RENDER_WORKER_TOKEN: token },
      ),
    ).toThrow('exactly one')
    expect(() =>
      documentPageRendererEntryInternals.workerProfileFromArgv(
        ['entry', profileArgument, tokenArgument],
        {},
      ),
    ).toThrow('token')
    await rm(requestRoot, { recursive: true })
  })

  it('reads worker PNGs sequentially with byte bounds and rejects reparse handoffs', async () => {
    const output = await mkdtemp(join(tmpdir(), 'cata-doc-render-worker-pages-'))
    await writeFile(join(output, 'page-1.png'), Buffer.alloc(10, 1))
    await writeFile(join(output, 'page-2.png'), Buffer.alloc(10, 2))

    await expect(
      documentPageRendererEntryInternals.readOwnedWorkerImages(
        [join(output, 'page-1.png'), join(output, 'page-2.png')],
        output,
        { maxPngBytes: 20, maxTotalPngBytes: 15 },
      ),
    ).rejects.toThrow('aggregate')

    await rm(join(output, 'page-1.png'))
    await symlink(join(output, 'page-2.png'), join(output, 'page-1.png'), 'file')
    await expect(
      documentPageRendererEntryInternals.readOwnedWorkerImages(
        [join(output, 'page-1.png')],
        output,
        { maxPngBytes: 20, maxTotalPngBytes: 20 },
      ),
    ).rejects.toThrow('non-reparse')
    await rm(output, { recursive: true, force: true })
  })

  it('does not recursively delete a request-root replacement present before quarantine', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-test-'))
    const owned = await lstat(root, { bigint: true })
    await rm(root, { recursive: true })
    await mkdir(root)
    await writeFile(join(root, 'replacement.txt'), 'do not delete')
    let quarantine = ''

    await expect(
      documentPageRendererEntryInternals.quarantineOwnedRequestRoot(
        root,
        { dev: owned.dev, ino: owned.ino },
        {
          afterRename: async (path) => {
            quarantine = path
          },
        },
      ),
    ).rejects.toThrow('identity')
    expect(await readFile(join(quarantine, 'replacement.txt'), 'utf8')).toBe('do not delete')

    await rm(quarantine, { recursive: true, force: true })
  })

  it('does not recursively delete a replacement raced in after quarantine rename', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cata-doc-render-request-test-'))
    await writeFile(join(root, 'owned.txt'), 'owned')
    const owned = await lstat(root, { bigint: true })
    let quarantine = ''
    let displaced = ''

    await expect(
      documentPageRendererEntryInternals.quarantineOwnedRequestRoot(
        root,
        { dev: owned.dev, ino: owned.ino },
        {
          afterRename: async (path) => {
            quarantine = path
            displaced = `${path}-owned`
            await rename(path, displaced)
            await mkdir(path)
            await writeFile(join(path, 'replacement.txt'), 'do not delete')
          },
        },
      ),
    ).rejects.toThrow('identity')
    expect(await readFile(join(quarantine, 'replacement.txt'), 'utf8')).toBe('do not delete')
    expect(await readFile(join(displaced, 'owned.txt'), 'utf8')).toBe('owned')

    await rm(quarantine, { recursive: true, force: true })
    await rm(displaced, { recursive: true, force: true })
  })

  it('rechecks the pinned worker PNG size and rejects same-inode growth before reading', async () => {
    const output = await mkdtemp(join(tmpdir(), 'cata-doc-render-worker-pages-'))
    const image = join(output, 'page-1.png')
    await writeFile(image, Buffer.alloc(10, 1))

    await expect(
      documentPageRendererEntryInternals.readOwnedWorkerImages(
        [image],
        output,
        { maxPngBytes: 20, maxTotalPngBytes: 20 },
        {
          afterLstat: async () => {
            await writeFile(image, Buffer.alloc(21, 2))
          },
        },
      ),
    ).rejects.toThrow('PNG byte limit')

    await rm(output, { recursive: true, force: true })
  })
})
