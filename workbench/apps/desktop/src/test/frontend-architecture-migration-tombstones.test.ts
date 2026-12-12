import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  productionSources,
  source,
} from "./frontend-architecture-test-support";

const CATALYST_SKIN_FEATURE_PREFIXES = [
  ".navigation-rail",
  ".thread-row",
  ".message-",
  ".activity-",
  ".composer",
  ".conversation-navigator",
  ".artifact-",
  ".automation-",
  ".integration-",
  ".provider-",
  ".research-repository-",
  ".broker-report",
  ".rss-",
  ".wechat-",
  ".followed-",
  ".launcher-",
  ".transfer-station",
] as const;
const REMOVED_GLOBAL_FEATURE_STYLES = [
  "src/styles/account.css",
  "src/styles/shell.css",
  "src/styles/conversation.css",
  "src/styles/integrations.css",
  "src/styles/settings.css",
  "src/styles/automations.css",
  "src/styles/launchers.css",
  "src/styles/transitions.css",
] as const;

describe("Workbench frontend migration tombstones", () => {
  it("keeps transfer sources and the station presentation on semantic boundaries", () => {
    expect(existsSync(resolve(process.cwd(), "src/features/send-to-conversation")))
      .toBe(false);
    const trigger = source("src/features/transfer-station/TransferStationTrigger.tsx");
    const stationCss = source("src/features/transfer-station/transfer-station.css");
    expect(trigger).not.toContain("transfer-station-glass-back");
    expect(trigger).not.toContain("transfer-station-glass-front");
    expect(stationCss).not.toContain("transfer-station-glass-back");
    expect(stationCss).not.toContain("transfer-station-glass-front");
  });

  it("keeps private Feature selectors out of the global Cata skin", () => {
    const skin = source("src/styles/catalyst-skin.css");

    for (const prefix of CATALYST_SKIN_FEATURE_PREFIXES) {
      expect(skin, `${prefix} belongs to its Feature owner`).not.toContain(prefix);
    }
  });

  it("loads Feature CSS from Feature entries instead of the global renderer entry", () => {
    for (const path of REMOVED_GLOBAL_FEATURE_STYLES) {
      expect(existsSync(resolve(process.cwd(), path)), `${path} must stay removed`).toBe(false);
    }
  });

  it("does not add a committed workspace cleanup surface", () => {
    const production = productionSources()
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(production).not.toMatch(
      /cleanupConversationWorkspace|deleteConversationWorkspace/,
    );
  });
});
