export type NativeColorScheme = "light" | "dark";

export interface AppearanceHostBridge {
  setTheme(theme: NativeColorScheme): Promise<void>;
}

export async function setWorkbenchTheme(theme: NativeColorScheme): Promise<void> {
  await window.catalystDesktop?.setWorkbenchTheme?.(theme);
}

export const appearanceHostBridge: AppearanceHostBridge = { setTheme: setWorkbenchTheme };
