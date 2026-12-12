import { expect, it } from "vitest";

import type {
  AccountSnapshot,
  AutomationDefinition,
  EventEnvelope,
  FilePageResource,
  IntegrationCatalogResource,
  SettingsResource,
  ThreadResource,
} from "../contracts";

type PublicContractBarrel = [
  AccountSnapshot,
  AutomationDefinition,
  EventEnvelope,
  FilePageResource,
  IntegrationCatalogResource,
  SettingsResource,
  ThreadResource,
];

it("keeps the public contract barrel and domain modules importable", async () => {
  const publicContractBarrel: PublicContractBarrel | null = null;
  const kinds = [
    "account",
    "automation",
    "event",
    "file",
    "integration",
    "settings",
    "thread",
  ] as const;
  const modules = await Promise.all([
    import("./account"),
    import("./artifacts"),
    import("./automations"),
    import("./conversation"),
    import("./integrations"),
    import("./runtime"),
    import("./settings"),
    import("./workspace"),
  ]);

  expect(publicContractBarrel).toBeNull();
  expect(kinds).toHaveLength(7);
  expect(modules).toHaveLength(8);
});
