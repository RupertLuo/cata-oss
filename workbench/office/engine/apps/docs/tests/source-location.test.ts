import { expect, it } from 'vitest'
import { locateDocumentSource } from '../src/renderer/source-location'

it('locates text spanning formatting runs and highlights the containing table cell', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>Overview</p><table><tbody><tr><td><p>Email <strong>91.7%</strong> achieved</p></td></tr></tbody></table>'
  const before = root.innerHTML
  const result = locateDocumentSource(root, 'Email 91.7% achieved')
  expect(result).toEqual({ status: 'matched', value: root.querySelector('td') })
  expect(root.innerHTML).toBe(before)
  root.insertAdjacentHTML('beforeend', '<p>Email 91.7% achieved</p>')
  expect(locateDocumentSource(root, 'Email 91.7% achieved').status).toBe('ambiguous')
})
it('restricts matching to the cited page without reflowing or modifying the document', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>same quote</p><div class="page-gap"></div><p>same quote</p>'
  const [first, second] = [...root.querySelectorAll('p')]
  first!.getBoundingClientRect = () => ({ top: 0, bottom: 20 } as DOMRect)
  second!.getBoundingClientRect = () => ({ top: 130, bottom: 160 } as DOMRect)
  root.querySelector('.page-gap')!.getBoundingClientRect = () => ({ top: 100, bottom: 120 } as DOMRect)
  expect(locateDocumentSource(root, 'same quote', 2)).toEqual({ status: 'matched', value: second })
  expect(locateDocumentSource(root, 'same quote', 3).status).toBe('missing')
})
