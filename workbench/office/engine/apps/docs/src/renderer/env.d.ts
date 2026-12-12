/// <reference types="vite/client" />

import type { DesktopApi } from '../shared/ipc'
import type { ProjectApi } from '@genoffice/project-store'
import type { EmbeddedWorkspaceApi } from '@genoffice/office-runtime'
import type { PageRenderAutomationState, PreparedPageCapture } from './page-render-automation'

declare global {
  interface Window {
    desktop: DesktopApi
    projectApi: ProjectApi
    cataOfficeWorkspace: EmbeddedWorkspaceApi
    __cataPageRenderer?: {
      getState(): PageRenderAutomationState
      preparePage(page: number): Promise<PreparedPageCapture>
    }
    __cataPageRendererFailure?: string
  }
}

export {}
