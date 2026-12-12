import { describe, expect, it } from "vitest";

import { materializeLocalArticle } from "./local-article";

describe("materializeLocalArticle", () => {
  it("keeps only supported embedded images inside the offline document", () => {
    const document = materializeLocalArticle({
      html: `<!doctype html><html><head><style>p { color: black; }</style></head><body>
        <img src="data:image/png;base64,iVBORw==">
        <img src="https://remote.example/image.png">
        <img src="data:image/svg+xml;base64,PHN2Zz4=">
        <a href="https://remote.example/article">remote</a><a href="#section">section</a>
      </body></html>`,
    });

    expect(document.srcDoc).toContain('src="data:image/png;base64,iVBORw=="');
    expect(document.srcDoc).not.toContain('src="https://remote.example');
    expect(document.srcDoc).not.toContain("data:image/svg+xml");
    expect(document.srcDoc).not.toContain('href="https://remote.example');
    expect(document.srcDoc).toContain('href="#section"');
    expect(document.srcDoc).toContain("default-src 'none'");
    expect(document.srcDoc).toContain("img-src data:");
  });

  it("keeps sanitized inline layout inside the offline deny-by-default document", () => {
    const document = materializeLocalArticle({
      html: '<p style="color:red;line-height:2">formatted</p><a href="https://remote.example">remote</a>',
    });

    expect(document.srcDoc).toContain('style="color:red;line-height:2"');
    expect(document.srcDoc).toContain("default-src 'none'");
    expect(document.srcDoc).toContain("style-src 'unsafe-inline'");
    expect(document.srcDoc).not.toContain('href="https://remote.example"');
  });
});
