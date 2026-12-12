import { expect, it } from 'vitest'
import { findUniqueSourceText } from '../src/source-text-location'

it('matches wrapped text, rejects ambiguous paragraphs and never guesses numeric substrings', () => {
  const candidates = [{ value: 'a', text: 'Email SLA\n 91.7%' }, { value: 'b', text: 'Live chat SLA 96.2%' }]
  expect(findUniqueSourceText(candidates, 'Email SLA 91.7%')).toEqual({ status: 'matched', value: 'a' })
  expect(findUniqueSourceText(candidates, 'SLA')).toEqual({ status: 'ambiguous' })
  expect(findUniqueSourceText([{ value: 1, text: '195% / 13.490' }], '95%')).toEqual({ status: 'missing' })
  expect(findUniqueSourceText([{ value: 1, text: '195% / 13.490' }], '13.49')).toEqual({ status: 'missing' })
  expect(findUniqueSourceText(candidates, 'SLA', value => value === 'b')).toEqual({ status: 'matched', value: 'b' })
})
it('charges a finite search budget and does not return an unverified partial match', () => {
  let visited = 0
  function* large() { for (let i = 0; i < 20000; i++) { visited++; yield { value: i, text: i === 0 ? 'source' : '' } } }
  expect(findUniqueSourceText(large(), 'source')).toEqual({ status: 'budget' })
  expect(visited).toBe(10001)
  expect(findUniqueSourceText([{ value: 1, text: 'x'.repeat(2 * 1024 * 1024 + 1) }], 'x')).toEqual({ status: 'budget' })
})
