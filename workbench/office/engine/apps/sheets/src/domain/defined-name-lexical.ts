export const DEFINED_NAME_START_CLASS_SOURCE = '\\p{L}_\\\\'
export const DEFINED_NAME_CONTINUATION_CLASS_SOURCE = '\\p{L}\\p{M}\\p{N}_.\\\\'

const DEFINED_NAME_PATTERN = new RegExp(
  `^[${DEFINED_NAME_START_CLASS_SOURCE}][${DEFINED_NAME_CONTINUATION_CLASS_SOURCE}]*$`,
  'u',
)
const CELL_REFERENCE_PATTERN = /^(?:[A-Za-z]{1,3}[0-9]+|[Rr][0-9]*[Cc][0-9]*)$/
const BOOLEAN_PATTERN = /^(?:true|false)$/i
const RESERVED_PATTERN = /^_xlnm/i

export function isReservedDefinedName(name: string): boolean {
  return RESERVED_PATTERN.test(name)
}

export function isValidDefinedName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= 255 &&
    DEFINED_NAME_PATTERN.test(name) &&
    !CELL_REFERENCE_PATTERN.test(name) &&
    !BOOLEAN_PATTERN.test(name) &&
    !isReservedDefinedName(name)
  )
}
