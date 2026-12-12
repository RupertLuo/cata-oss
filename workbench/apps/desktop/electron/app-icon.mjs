import path from "node:path";

export function runtimeAppIconPath(desktopRoot, dark = false) {
  return path.join(desktopRoot, "build", dark ? "icon-dark.png" : "icon.png");
}

export function configureRuntimeAppIcon({ app, desktopRoot, nativeTheme, platform = process.platform }) {
  const iconPath = runtimeAppIconPath(desktopRoot, nativeTheme?.shouldUseDarkColors === true);
  if (platform === "darwin" && app.dock) app.dock.setIcon(iconPath);
  return iconPath;
}
