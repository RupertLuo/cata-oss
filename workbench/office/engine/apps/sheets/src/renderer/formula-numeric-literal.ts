/**
 * Univer 0.25.1's ValueObjectFactory requires Number(token).toString() === token.
 * A formula literal such as 0.000000001 therefore becomes text (JS emits 1e-9),
 * and 8 < 0.000000001 incorrectly succeeds because numbers sort before text.
 * Correct only numeric AST leaves in this runtime. Cell text, quoted literals,
 * percent operators, references, names and the stored formula remain untouched.
 */
import { NumberValueObject, ValueNodeFactory } from '@univerjs/engine-formula'

import type { UniverRuntime } from './univer-state'

const DECIMAL_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

export function installFormulaNumericLiteralFix(runtime: UniverRuntime): { dispose(): void } {
  const factory = runtime.univer.__getInjector().get(ValueNodeFactory)
  const original = factory.create
  factory.create = function (token) {
    const node = original.call(this, token)
    if (DECIMAL_LITERAL.test(token) && Number.isFinite(Number(token))) {
      const value = Number(token)
      // Keep the original AST token for formula editing/serialization. Only
      // execution uses the numeric value, never the general string factory.
      node.execute = () => node.setValue(NumberValueObject.create(value))
    }
    return node
  }
  return { dispose() { factory.create = original } }
}
