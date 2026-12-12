import { useEffect } from 'react'

export function useReportSlidesSessionState(
  dirty: boolean,
  readOnly: boolean,
  filePath: string | null | undefined,
): void {
  useEffect(() => {
    window.slidesApi.reportSessionState({
      dirty,
      readOnly,
      ...(filePath === null || filePath === undefined ? {} : { filePath }),
    })
  }, [dirty, readOnly, filePath])
}
