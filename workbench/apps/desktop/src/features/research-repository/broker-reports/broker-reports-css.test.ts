import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const stylesheets = [
  "src/features/research-repository/research-repository.css",
  "src/features/research-repository/broker-reports/broker-reports.css",
].map((file) => readFileSync(resolve(process.cwd(), file), "utf8"));
const featureSource = readFileSync(
  resolve(process.cwd(), "src/features/research-repository/ResearchRepositoryFeature.tsx"),
  "utf8",
);
const brokerPageSource = readFileSync(
  resolve(process.cwd(), "src/features/research-repository/broker-reports/BrokerReportsPage.tsx"),
  "utf8",
);

describe("research repository styles", () => {
  it("loads product and broker-report styles from their owning entry points", () => {
    expect(featureSource).toContain('import "./research-repository.css"');
    expect(featureSource).not.toContain('import "./broker-reports/broker-reports.css"');
    expect(brokerPageSource).toContain('import "./broker-reports.css"');
  });

  it("keeps repository styles scoped to its feature boundary", () => {
    for (const css of stylesheets) {
      expect(css).not.toMatch(/selected-channel|wechat|ib-tool/);
      const selectors = [...css.matchAll(/^([.:][^{]+)\s*\{/gm)]
        .map((match) => match[1].trim());
      expect(selectors.length).toBeGreaterThan(0);
      for (const selector of selectors) {
        expect(
          selector.includes(".research-repository-page")
          || selector.includes(".broker-reports-history-"),
        ).toBe(true);
      }
    }
  });

  it("owns a draggable titlebar and non-drag interactive controls", () => {
    const css = stylesheets[0];
    expect(css).toMatch(
      /\.research-repository-page \.research-repository-titlebar\s*\{[^}]*min-height:\s*52px[^}]*app-region:\s*drag/s,
    );
    expect(css).toMatch(
      /\.research-repository-page \.research-repository-titlebar button\s*\{[^}]*app-region:\s*no-drag/s,
    );
  });

  it("keeps the broker-report tab inside a full-height flex boundary", () => {
    const css = stylesheets[0];
    expect(css).toMatch(
      /\.research-repository-page \.research-repository-tabpanel\s*\{[^}]*display:\s*flex[^}]*flex:\s*1[^}]*min-height:\s*0[^}]*overflow:\s*hidden/s,
    );
  });

  it("provides visible keyboard focus within the broker report tab", () => {
    const css = stylesheets[1];
    expect(css).toMatch(/\.research-repository-page[^{}]*:focus-visible\s*\{[^}]*outline:/s);
  });

  it("reserves stable page geometry before a nearby PDF canvas renders", () => {
    const css = stylesheets[1];
    expect(css).toMatch(
      /\.research-repository-page \.broker-report-pdf-page-slot\s*\{[^}]*aspect-ratio:\s*210\s*\/\s*297/s,
    );
  });
});
