// Boundary: the Electron visualization bridge, exposed to Features as one optional capability.

export type VisualizationHost = NonNullable<Window["catalystDesktop"]["visualizations"]>;

export function getVisualizationHost(): VisualizationHost | null {
  return window.catalystDesktop?.visualizations ?? null;
}
