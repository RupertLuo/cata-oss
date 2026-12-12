/// <reference types="vite/client" />
import type { SlidesApi } from '../shared/ipc'
import type { EmbeddedWorkspaceApi } from '@genoffice/office-runtime'

declare global {
  interface Window {
    slidesApi: SlidesApi
    cataOfficeWorkspace: EmbeddedWorkspaceApi
  }
}

export {}
