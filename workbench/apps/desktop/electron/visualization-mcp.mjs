import {
  VISUALIZATION_INSPECT_TOOL,
  validateInspection,
} from "./visualization-inspection.mjs";
import { CALCULATION_EVIDENCE_CONTRACT } from "./calculation-evidence-contract.mjs";

// The Main guest contract also requires negotiated Runtime artifact capture. Never infer it from the desktop version.
export const VISUALIZATION_CAPABILITY = Object.freeze({
  version: 1,
  referenceFence: "cata-visualization",
  evidenceFence: "cata-evidence",
  evidenceAnchors: ["pdfPage", "tableRow", "officeText"],
  bridge: {
    resize: true,
    proposeFollowup: "user-reviewed draft only",
    theme: true,
  },
  maxHtmlBytes: 1048576,
  maxActiveGuests: 3,
  network: false,
  node: false,
  hostTools: false,
  temporaryInteractionState: true,
});
export async function handleVisualizationMcpRequest(request, host = {}) {
  if (request.method === "initialize")
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "cata-visualizations", version: "1.0.0" },
    };
  if (request.method === "ping") return {};
  if (request.method === "tools/list")
    return {
      tools: [
        VISUALIZATION_INSPECT_TOOL,
        {
          name: "capabilities",
          description:
            "Discover this desktop's evidence links, immutable source references, and inline artifact contract. Call once for analysis using supplied sources or a requested file deliverable, including ordinary text, Word, and native spreadsheet charts; interactive HTML is optional. Follow the returned capability flags and schemas to link key supported claims in the final reply. For an interactive artifact, write a self-contained HTML file in the current task workspace, compute its SHA-256, and include the versioned reference in the final message. The host resolves the matching completed immutable artifact; it never reads arbitrary model paths. Use the interactive-visualization Skill when interaction is useful, keeping charts, data and sources consistent for any subject.",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          annotations: {
            readOnlyHint: true,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
      ],
    };
  if (request.method === "tools/call" && request.params?.name === "inspect") {
    const input = validateInspection(request.params.arguments);
    const endpoint = new URL("/v1/visualizations/inspect", host.url);
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      endpoint.username ||
      endpoint.password ||
      !host.token
    )
      throw new Error("Visualization host must be authenticated loopback.");
    const response = await (host.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${host.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.timeout(8500),
    });
    if (!response.ok)
      throw new Error("Cata Electron visualization inspection is unavailable.");
    const result = await response.json();
    if (!Array.isArray(result.content))
      throw new Error("Invalid visualization inspection response.");
    return result;
  }
  if (
    request.method !== "tools/call" ||
    request.params?.name !== "capabilities"
  )
    throw new Error("Unknown visualization tool.");
  const capture = await readArtifactCaptureCapability(host);
  if (!capture.supported)
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            available: false,
            electronVisualizationInspectionV1:
              capture.electronVisualizationInspectionV1 === true,
            reason: capture.reason,
            fallback:
              "This Runtime cannot confirm completed immutable artifact capture. Do not emit cata-visualization or cata-evidence fences. Use ordinary local file or web links; update the Runtime to enable inline snapshots.",
          }),
        },
      ],
    };
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ...VISUALIZATION_CAPABILITY,
          electronVisualizationInspectionV1:
            capture.electronVisualizationInspectionV1 === true,
          ...(capture.inlineEvidenceLinksV1
            ? {
                inlineEvidenceLinksV1: true,
                inlineEvidenceLink:
                  "Make key supported numeric claims clickable using Markdown [value](<cata-evidence:ENCODED_JSON>). The reference is the same ONE complete version-1 artifact object as evidenceReference below; compute ENCODED_JSON = encodeURIComponent(JSON.stringify(reference)) once with a script, and wrap the whole destination in angle brackets. Point facts to the exact PDF page, original table cell, or the supported officeText excerpt below, and workbook calculations to the final recalculated formula cell. For a count or rate aggregated from multiple records with no saved formula cell, link to the verified source artifact without a page/table anchor or quote that would falsely suggest one row contains the result; briefly state the calculation or denominator. Do not require a workbook or omit a key numeric link just because the task produced a document. The label may be rounded but any quote must match source text. The host resolves the immutable snapshot and opens its location in the right preview. A single linked label must not combine claims that its excerpt or anchored cell cannot all support; split the links or narrow the label to the supported claim. Do not guess a source by matching numbers, put multiple objects in the URL, or link to mutable workspace files as if they were verified snapshots.",
              }
            : {}),
          ...(capture.calculationEvidenceV1
            ? {
                calculationEvidenceV1: true,
                calculationEvidence: CALCULATION_EVIDENCE_CONTRACT,
              }
            : {}),
          reference: {
            version: 1,
            path: "relative/path.html",
            digest:
              "SHA-256 of final HTML bytes, 64 lowercase hexadecimal characters",
            title: "Short title",
          },
          evidenceReference: {
            version: 1,
            title: "Short source title",
            quote: "Exact text from the cited PDF page",
            period: "FY2025",
            unit: "million",
            currency: "CNY",
            source: {
              type: "artifact",
              path: "sources/report.pdf",
              digest:
                "SHA-256 of final source bytes, 64 lowercase hexadecimal characters",
              page: 2,
            },
          },
          tableEvidenceSource: {
            type: "artifact",
            path: "sources/facts.csv",
            digest:
              "SHA-256 of final source bytes, 64 lowercase hexadecimal characters",
            table: { row: 4, column: 2 },
          },
          officeTextEvidence: {
            formats: ["docx", "pptx"],
            quoteField: "quote",
            maxQuoteCharacters: 2000,
            rules:
              "Use the existing evidenceReference object with an exact, distinctive excerpt from one Word paragraph/table cell or one PowerPoint text element. quote belongs at the reference root, not inside source. Prefer a short complete phrase over an isolated repeated number. For PPTX, source.page is the verified one-based slide number. For DOCX, omit source.page unless verified in Cata's rendered pagination; OOXML paragraph order is not a page or line number. Without page, the host searches the document. The read-only Cata Office preview highlights only a unique text match; absent, ambiguous or over-budget matches remain explicitly unlocated. Do not invent line numbers, element IDs or coordinates. Images without parsed text cannot be located by quote. A text match does not verify the claim's meaning or calculation.",
          },
          evidenceRules:
            "Each cata-evidence fence contains exactly ONE JSON object, never an array or an enclosing references object. For multiple sources, repeat the fence. An artifact source.path is relative to the current task workspace. For authorized supplied files outside it, preserve the originals and make task-local copies before capture; never use an absolute external source.path. Use the evidenceReference shape; for an exact CSV/XLSX record use tableEvidenceSource and quote the actual cited text. Row/column are one-based original-file coordinates including headers; include the exact sheet name for XLSX. A source may have a page or table anchor, never both. For an aggregate, omit a misleading single-cell anchor or quote from the main source. When calculationEvidenceV1 is available, attach the calculationEvidence contract to important computed claims so the right preview explains the selected inputs and arithmetic; a whole-file link alone does not complete this trace. Finalize every input source and compute its actual SHA-256 before the final reply. Published artifact references open immutable snapshots: a later workspace edit does not invalidate the stored older bytes. Use the new digest for revised claims and distinguish outdated data from a broken reference. Human review is recorded only by the user's UI action, not by model fields.",
          fallback:
            "Also link the standalone HTML file. Ordinary HTML fences remain code. No external resources, fetch, filesystem, popups, downloads or arbitrary host calls. The optional cataVisualization bridge supports bounded resize and user-reviewed draft proposals only. Local filtering, tables and parameter changes are supported; reopening resets temporary state. Do not emit a reference before the final file is complete.",
        }),
      },
    ],
  };
}

async function readArtifactCaptureCapability({
  url,
  token,
  fetchImpl = fetch,
}) {
  if (typeof url !== "string" || typeof token !== "string" || !token) {
    return { supported: false, reason: "runtimeArtifactCaptureUnavailable" };
  }
  try {
    const endpoint = new URL("/v1/artifacts/capability", url);
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      endpoint.username ||
      endpoint.password
    ) {
      return { supported: false, reason: "runtimeArtifactCaptureUnavailable" };
    }
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok)
      return { supported: false, reason: "runtimeArtifactCaptureUnavailable" };
    const text = await response.text();
    if (text.length > 4096)
      return { supported: false, reason: "runtimeArtifactCaptureUnavailable" };
    const value = JSON.parse(text);
    return {
      supported: value?.completedArtifactCaptureV1 === true,
      electronVisualizationInspectionV1:
        value?.electronVisualizationInspectionV1 === true,
      inlineEvidenceLinksV1:
        value?.completedArtifactCaptureV1 === true &&
        value?.inlineEvidenceLinksV1 === true,
      calculationEvidenceV1:
        value?.completedArtifactCaptureV1 === true &&
        value?.inlineEvidenceLinksV1 === true &&
        value?.calculationEvidenceV1 === true,
      reason: "runtimeArtifactCaptureUnsupported",
    };
  } catch {
    return { supported: false, reason: "runtimeArtifactCaptureUnavailable" };
  }
}

export async function dispatchArtifactCaptureCapability(requestDesktop) {
  const response = await requestDesktop({
    method: "GET",
    path: "/v1/desktop/artifacts/capability",
    headers: [],
  });
  if (
    response?.status !== 200 ||
    typeof response.body !== "string" ||
    response.body.length > 8192
  ) {
    return { completedArtifactCaptureV1: false };
  }
  try {
    const value = JSON.parse(
      Buffer.from(response.body, "base64").toString("utf8"),
    );
    return {
      completedArtifactCaptureV1: value?.completedArtifactCaptureV1 === true,
      ...(value?.completedArtifactCaptureV1 === true &&
      value?.inlineEvidenceLinksV1 === true
        ? { inlineEvidenceLinksV1: true }
        : {}),
      ...(value?.completedArtifactCaptureV1 === true &&
      value?.inlineEvidenceLinksV1 === true &&
      value?.calculationEvidenceV1 === true
        ? { calculationEvidenceV1: true }
        : {}),
    };
  } catch {
    return { completedArtifactCaptureV1: false };
  }
}
