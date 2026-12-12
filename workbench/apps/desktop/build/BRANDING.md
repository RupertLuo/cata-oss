# Cata brand assets

- `icon.png`: default and light-appearance icon, silver folded C on a graphite tile (1024 × 1024 RGBA).
- `icon-dark.png`: dark-appearance counterpart, graphite folded C on a silver tile.
- `icon.ico`: Windows default icon, with 16, 24, 32, 48, 64, 128 and 256 px representations.
- `icon.icns`: macOS default icon, with standard and Retina representations through 1024 px.
- `cata-wordmark.svg`: outlined, rounded Cata lettering; no installed font dependency.
- `cata-wordmark-small.svg`: optically heavier lettering for the navigation rail's 24 px slot.
- `../src/assets/brand/cata-logo.svg`: standalone default horizontal lockup.

The raster icon artwork was prepared with the built-in image generation tool from the approved
folded-C reference. Final direction: silver ribbon on graphite for the default/light icon, with
the inverse palette for dark appearance. Packaging formats are exports of `icon.png`; retain
alpha outside the rounded tile. The small wordmark uses 40-unit strokes instead of the display
wordmark's 34-unit strokes to compensate for small-size rendering.

The renderer selects its variant using the explicit `catalyst` / `catalyst-dark` application
theme. The startup page and running native icon follow Electron's native appearance. Installed
Finder/Explorer icons use the default asset. Replacing images or labels does not rename theme IDs.

## Compatibility identity

Visible product name, bundle/executable names and new release filenames are Cata. The application
ID `com.ruipul.catalyst`, package namespace, protocol IDs, data-root markers, existing user-data
directories, Runtime names and signing identities remain unchanged. These are compatibility
identifiers, not product labels.

Windows upgrades reuse the registered installation directory and recognize both `Cata.exe` and
legacy `Catalyst.exe` / `Catalyst Preview.exe` before replacing program files. Existing directory
names can therefore remain Catalyst. Native installer acceptance must cover both legacy-to-Cata
and Cata-to-Cata upgrades, automatic update, shortcuts and uninstall. macOS acceptance must cover
installing `Cata.app` and updating an existing signed Catalyst bundle; an existing bundle's parent
path can remain unchanged during an in-place update. Do not rename or delete user data as branding.
