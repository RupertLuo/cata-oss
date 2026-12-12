export const ABSOLUTE_PATH_PLACEHOLDER = '%ABSOLUTE_PATH%'

const DOUBLE_QUOTED_ABSOLUTE_PATH =
  /"(?:\\\\\?\\(?:UNC\\)?[^"\r\n]+|\\\\[^"\r\n]+|[A-Za-z]:[\\/][^"\r\n]+|\/(?!\/)[^"\r\n]+)"/g
const SINGLE_QUOTED_ABSOLUTE_PATH =
  /'(?:\\\\\?\\(?:UNC\\)?[^'\r\n]+|\\\\[^'\r\n]+|[A-Za-z]:[\\/][^'\r\n]+|\/(?!\/)[^'\r\n]+)'/g
const UNQUOTED_WINDOWS_ABSOLUTE_PATH =
  /(^|[\s(=,:])(?:\\\\\?\\(?:UNC\\)?|\\\\|[A-Za-z]:[\\/])[^\r\n"'<>|]*$/gm
const UNQUOTED_POSIX_ABSOLUTE_PATH = /(^|[\s(=,:])\/(?![/*\s])[^\r\n"'<>|]*$/gm

/** Redacts filesystem absolute paths while leaving formula/prose slashes alone. */
export function redactAbsolutePaths(value: string): string {
  return value
    .replace(DOUBLE_QUOTED_ABSOLUTE_PATH, `"${ABSOLUTE_PATH_PLACEHOLDER}"`)
    .replace(SINGLE_QUOTED_ABSOLUTE_PATH, `'${ABSOLUTE_PATH_PLACEHOLDER}'`)
    .replace(UNQUOTED_WINDOWS_ABSOLUTE_PATH, `$1${ABSOLUTE_PATH_PLACEHOLDER}`)
    .replace(UNQUOTED_POSIX_ABSOLUTE_PATH, `$1${ABSOLUTE_PATH_PLACEHOLDER}`)
}
