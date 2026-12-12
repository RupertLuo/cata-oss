import { createRoot } from 'react-dom/client'
import { Ribbon } from '../../src/renderer/components/Ribbon'
import { workbenchProps } from './ribbon-props'

createRoot(document.getElementById('root')!).render(
  <>
    <Ribbon {...workbenchProps()} />
    <main data-testid="document-surface">Slide surface</main>
  </>,
)
