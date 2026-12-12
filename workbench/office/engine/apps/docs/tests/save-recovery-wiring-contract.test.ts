import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const sourcePath = join(import.meta.dirname, '../src/main/docs-main.ts')
const sourceText = readFileSync(sourcePath, 'utf8')
const sourceFile = ts.createSourceFile(
  sourcePath,
  sourceText,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
)

// These handlers close over Electron and substantial process-wide state, so a
// factory extraction would widen this focused change considerably. Parse the
// real production source instead: this contract fails if a handler moves the
// recovery gate outside its scope or performs an await before revocation.

function handlerFor(channel: string): ts.ArrowFunction | ts.FunctionExpression {
  let found: ts.ArrowFunction | ts.FunctionExpression | undefined
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(sourceFile) === 'ipcMain' &&
      node.expression.name.text === 'handle' &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === channel
    ) {
      const listener = node.arguments[1]
      if (listener && (ts.isArrowFunction(listener) || ts.isFunctionExpression(listener))) {
        found = listener
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (!found) throw new Error(`Missing production IPC handler ${channel}`)
  return found
}

function assertRecoveryGateBeforeFirstAwait(
  channel: string,
  method: 'save' | 'saveAs' | 'saveNew',
  pathExpression: string,
): void {
  const handler = handlerFor(channel)
  let gate: ts.CallExpression | undefined
  const awaits: ts.AwaitExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isAwaitExpression(node)) awaits.push(node)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(sourceFile) === 'productionSaveRecovery' &&
      node.expression.name.text === method
    ) {
      gate = node
    }
    ts.forEachChild(node, visit)
  }
  visit(handler.body)

  expect(gate, `${channel} must call productionSaveRecovery.${method}`).toBeDefined()
  expect(gate!.arguments[0]?.getText(sourceFile)).toBe(pathExpression)
  const directReturn = ts.isReturnStatement(gate!.parent) && gate!.parent.expression === gate
  const awaitedReturn =
    ts.isAwaitExpression(gate!.parent) &&
    gate!.parent.expression === gate &&
    ts.isReturnStatement(gate!.parent.parent)
  expect(directReturn || awaitedReturn, `${channel} must return the recovery-gated operation`).toBe(
    true,
  )
  const awaitsBeforeGate = awaits.filter((node) => node.end < gate!.getStart(sourceFile))
  expect(awaitsBeforeGate, `${channel} must revoke before its first await`).toEqual([])
}

describe('production save recovery wiring contract', () => {
  it('locks every DOCX save IPC handler to its exact recovery scope before first await', () => {
    assertRecoveryGateBeforeFirstAwait('docs:save', 'save', 'filePath')
    assertRecoveryGateBeforeFirstAwait('docs:save-as', 'saveAs', 'previousPath')
    assertRecoveryGateBeforeFirstAwait('docs:save-new', 'saveNew', 'previousPath')
  })

  it('wires the production orchestrator to the session generation manager', () => {
    expect(sourceText).toMatch(
      /createProductionSaveRecoveryOrchestrator\(\s*\(path\)\s*=>\s*recoveryGenerations\.invalidatePath\(path\),?\s*\)/,
    )
  })
})
