// Boundary: native Workbench window activity, distinct from DOM focus.
export type WindowActivity = { focused: boolean; visible: boolean };

export function readWindowActivity(): Promise<WindowActivity> | undefined {
  return window.catalystDesktop?.getWindowActivity?.();
}

export function onWindowActivityChanged(listener: (activity: WindowActivity) => void) {
  return window.catalystDesktop?.onWindowActivityChanged?.(listener);
}
