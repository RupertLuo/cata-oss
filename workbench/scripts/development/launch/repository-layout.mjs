import path from "node:path";

export function resolveSiblingCheckout(workbenchRoot, checkoutName, exists) {
  const root = path.resolve(workbenchRoot);
  let current = root;
  while (true) {
    const parent = path.dirname(current);
    const candidate = path.join(parent, checkoutName);
    if (exists(candidate)) return candidate;
    if (parent === current) break;
    current = parent;
  }
  return path.join(path.dirname(root), checkoutName);
}
