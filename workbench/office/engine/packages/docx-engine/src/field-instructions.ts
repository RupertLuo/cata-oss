export const EDITABLE_INLINE_FIELD_RE =
  /^\s*(DATE|TIME|CREATEDATE|SAVEDATE|NUMPAGES|FILENAME|AUTHOR|PAGE|CITATION|BIBLIOGRAPHY)\b/i
export const EDITABLE_WRAPPER_FIELD_RE = /^\s*HYPERLINK\b/i

export function isSafeEditableInlineFieldInstruction(instruction: string): boolean {
  return EDITABLE_INLINE_FIELD_RE.test(instruction)
}

export function isSafeEditableFieldWrapperInstruction(instruction: string): boolean {
  return EDITABLE_WRAPPER_FIELD_RE.test(instruction)
}

export function isSafeEditableFieldSet(
  instruction: string,
  wrapperInstruction?: string | null,
  innerInstructions?: readonly string[] | null,
): boolean {
  return (
    isSafeEditableInlineFieldInstruction(instruction) &&
    (!wrapperInstruction || isSafeEditableFieldWrapperInstruction(wrapperInstruction)) &&
    (!innerInstructions ||
      innerInstructions.every((inner) => isSafeEditableFieldWrapperInstruction(inner)))
  )
}
