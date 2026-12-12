import { access, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { uniquePathCandidateIn } from '../src/unique-path-candidate'

describe('uniquePathCandidateIn', () => {
  it('returns the first free suffixed name without reserving or creating it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'unique-path-candidate-'))
    await writeFile(join(directory, 'draft.xlsx'), 'existing')
    await writeFile(join(directory, 'draft-2.xlsx'), 'existing')

    const candidate = uniquePathCandidateIn(directory, 'draft.xlsx')
    expect(candidate).toBe(join(directory, 'draft-3.xlsx'))
    await expect(access(candidate)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
