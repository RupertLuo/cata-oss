import { createRoot } from 'react-dom/client'
import { ExcelShell } from '../../src/renderer/ExcelShell'

const noop = () => {}
const empty = () => null
createRoot(document.getElementById('root')!).render(
  <>
    <ExcelShell
      workbenchCompact
      selectionFormat={null}
      onUndo={noop}
      onCommand={noop}
      statusMessage="Ready"
      zoomPercent={100}
      canSave
      onSave={noop}
      onRedo={noop}
      autoSave={false}
      onAutoSaveChange={noop}
      selectedChart={null}
      onGetSortColumns={() => []}
      onGetSheetProtection={() => false}
      onGetDefinedNames={() => ({ names: [], sheets: [] })}
      onDefinedNameAction={empty}
      onGetPivotFields={() => []}
      onGetSourceRange={() => 'A1:B2'}
      onCreatePivot={empty}
      onGetPivotEditSeed={empty}
      onEditPivot={empty}
      onRefreshPivot={empty}
      onIsSelectionInPivot={() => false}
      onGetActiveCell={() => 'A1'}
      onGetAnchorValue={empty}
      activeCellA1="A1"
      onGoToReference={empty}
      onListDefinedNames={() => []}
      onApplyFormula={empty}
      onCreateSubtotal={empty}
      onCreateConsolidate={empty}
      onGetConsolidateDefault={() => ''}
      onApplyHeaderFooter={empty}
      pageLayout={{ showGridlines: true }}
    />
    <main data-testid="document-surface">Sheet surface</main>
  </>,
)
