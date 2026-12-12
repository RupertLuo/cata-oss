export function applyWorkbenchNativeTheme(
  { nativeTheme, platform, window },
  theme,
) {
  if (theme !== "light" && theme !== "dark") {
    throw new Error("Workbench native theme is invalid.");
  }
  nativeTheme.themeSource = theme;
  if (platform === "win32") {
    window.setTitleBarOverlay(titleBarOverlayForTheme(theme));
  }
}

export function titleBarOverlayForTheme(theme) {
  return {
    color: "#00000000",
    symbolColor: theme === "dark" ? "#e6e5e3" : "#101923",
    height: 52,
  };
}
export function titleBarOptions(platform) {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 20, y: 18 },
    };
  }
  if (platform === "win32") {
    return {
      autoHideMenuBar: true,
      titleBarStyle: "hidden",
      titleBarOverlay: titleBarOverlayForTheme("light"),
    };
  }
  return {};
}
