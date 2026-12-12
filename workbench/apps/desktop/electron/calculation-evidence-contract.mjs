// Boundary: declares bounded calculation evidence; it does not read files or run expressions.
const source = {
  type: "object",
  additionalProperties: false,
  required: ["type", "path", "digest"],
  properties: {
    type: { const: "artifact" },
    path: { type: "string", minLength: 1, maxLength: 512 },
    digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
    page: { type: "integer", minimum: 1, maximum: 100000 },
  },
};
const id = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_]{0,31}$" };
const label = { type: "string", minLength: 1, maxLength: 200 };
const decimal = { type: "string", pattern: "^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$", maxLength: 128 };
const range = {
  type: "object",
  additionalProperties: false,
  required: ["startRow", "endRow", "startColumn", "endColumn"],
  properties: {
    sheet: { type: "string", minLength: 1, maxLength: 128 },
    startRow: { type: "integer", minimum: 1, maximum: 1048576 },
    endRow: { type: "integer", minimum: 1, maximum: 1048576 },
    startColumn: { type: "integer", minimum: 1, maximum: 16384 },
    endColumn: { type: "integer", minimum: 1, maximum: 16384 },
  },
};

export const CALCULATION_EVIDENCE_CONTRACT = Object.freeze({
  version: 1,
  field: "calculation",
  limits: { inputs: 16, steps: 32, rangesPerInput: 8, referencedCells: 4096, checks: 8, distinctSnapshotFilesPerTurn: 16, referenceBytes: 16384, encodedLinkLength: 16384 },
  readerLimits: {
    sourceBytes: 33554432,
    totalSourceBytes: 67108864,
    tableFormats: ["csv", "tsv", "xlsx", "xlsm"],
    tableLastRow: 10000,
    tableLastColumn: 256,
    tableWorkerTimeoutMs: 8000,
    intermediateDecimalDigits: 4096,
    delimitedText: { bytes: 4194304, parsedCells: 100000, separatorDirective: false },
    workbook: { zipEntries: 512, worksheets: 8, expandedEntryBytes: 8388608, expandedTotalBytes: 33554432, xmlCells: 100000, decompressionTimeoutMs: 5000 },
    extractedQuote: { pdfBytes: 8388608, pdfPageTextItems: 20000, pdfTimeoutMs: 8000, textBytes: 2097152, textCharacters: 500000 },
  },
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["version", "inputs", "steps", "result"],
    properties: {
      version: { const: 1 },
      formula: { type: "string", maxLength: 2000 },
      inputs: {
        type: "array", minItems: 1, maxItems: 16,
        items: { oneOf: [
          {
            type: "object", additionalProperties: false,
            required: ["id", "label", "kind", "source", "ranges", "reduce"],
            properties: {
              id, label, kind: { const: "table" },
              source: { ...source, properties: { type: source.properties.type, path: source.properties.path, digest: source.properties.digest } },
              ranges: { type: "array", minItems: 1, maxItems: 8, items: range },
              reduce: { enum: ["sum", "countNonEmpty", "countEqual"] },
              equals: { type: "string", maxLength: 2000 },
            },
          },
          {
            type: "object", additionalProperties: false,
            required: ["id", "label", "kind", "source", "quote", "value"],
            properties: { id, label, kind: { const: "extractedNumber" }, source, quote: { type: "string", minLength: 1, maxLength: 2000 }, value: decimal },
          },
        ] },
      },
      steps: {
        type: "array", maxItems: 32,
        items: {
          type: "object", additionalProperties: false,
          required: ["id", "op", "args"],
          properties: {
            id,
            op: { enum: ["add", "subtract", "multiply", "divide", "lt", "lte", "gt", "gte", "eq", "all", "any"] },
            args: { type: "array", minItems: 1, maxItems: 32, items: id },
          },
        },
      },
      result: {
        type: "object", additionalProperties: false,
        required: ["ref", "format", "expected"],
        properties: { ref: id, format: { enum: ["decimal", "percent", "integer", "boolean"] }, digits: { type: "integer", minimum: 0, maximum: 12 }, expected: { oneOf: [{ type: "string", maxLength: 200 }, { type: "boolean" }] } },
      },
      checks: {
        type: "array", maxItems: 8,
        items: { type: "object", additionalProperties: false, required: ["ref", "label", "expected"], properties: { ref: id, label, expected: { type: "boolean" } } },
      },
    },
  },
  rules: [
    "Attach this optional calculation object to the ordinary version-1 artifact EvidenceReference; retain source as a normal file fallback. Use only when calculationEvidenceV1 is true. Every input source must be a completed, digest-verified artifact in this task; all declared input files are captured together subject to the per-turn 16-file budget.",
    "Ranges use one-based ORIGINAL file coordinates including headers. Set the exact XLSX sheet name; CSV/TSV has one sheet. State the chosen period, grouping, numerator and denominator in input labels. Do not guess ranges by searching for the displayed result. End coordinates must not precede starts. Ranges within one input must not overlap, and all inputs together must reference at most 4096 cells. Blank/error/nonnumeric cells in sum and division by zero are errors, never zero or silently skipped. countNonEmpty counts nonempty source cells; countEqual requires equals and compares exact source text.",
    "The schema preserves full original spreadsheet coordinates, but this preview can read only the formats, row/column window, byte/expansion and time budgets in readerLimits. XLS is not supported for calculations. CSV/TSV must use their usual delimiter without a sep= directive. Encrypted, ZIP64 and unsupported ZIP structures are rejected. If a required original range or source cannot fit these budgets, use the ordinary source link plus the formula and explain the limit; never truncate or resample the population to make a complete-coverage claim.",
    "IDs must be unique. Each step may reference only inputs or earlier steps, never itself or a later step. add/multiply take at least two numbers; subtract/divide and comparisons take exactly two numbers; all/any take at least one boolean. No code, formula language, external workbook links or arbitrary expression evaluation is supported. Optional formula is a short explanation for display only; the structured steps determine the calculation.",
    'The result expected field is the exact formatted display, not an approximate raw value: percent with digits 1 uses the JSON string "83.3%", decimal with digits 2 uses "0.83", integer uses "3", and boolean uses a JSON boolean. Decimal/percent default digits is 2. Compare thresholds using the full unrounded result. Report a mismatch instead of changing inputs to fit a desired claim.',
    "For a rate over records, sum the specified numerator and denominator separately and then divide; do not average daily percentages. A claim that every period misses a target needs each period's own ratio/comparison followed by all, not a comparison of the combined rate alone. Each important derived claim should link to its own matching result/check.",
    "extractedNumber is an explicit model extraction from quoted text (for example a PDF policy target), with a canonical finite decimal value, a precise original-source quote and a page where supported. Show the original-source action. Snapshot/quote matching and arithmetic do not prove that a policy interpretation, selected population or extracted threshold is correct; these remain reviewable assumptions. Do not claim automatic semantic validation.",
    "The right preview shows how the value was calculated, selected source ranges, actual input values, arithmetic and any checks, with actions to open each original cell/page. If the contract or complete input range cannot be verified, keep an ordinary source link and explicitly state the missing calculation evidence. A whole-file link alone is not a completed calculation trace.",
  ],
});
