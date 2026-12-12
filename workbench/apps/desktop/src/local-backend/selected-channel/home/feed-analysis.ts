// Consumer contract for event analysis. Ranking and durable analysis jobs belong to Local Backend.
export interface SourcedStatement {
  text: string;
  sourceIds: string[];
}

export interface EventAnalysis {
  title: string;
  category: string;
  summary: string;
  sourceIds: string[];
  facts: SourcedStatement[];
  implications: (SourcedStatement & { confidence: "low" | "medium" | "high" })[];
  disagreements: SourcedStatement[];
  questions: string[];
  tags: string[];
  importance: number;
}

export interface AnalysisBatch {
  schemaVersion: 1;
  batchId: string;
  events: EventAnalysis[];
}

/** A batch must account for each submitted source exactly once, without inventing sources. */
export function decodeAnalysisBatch(value: unknown, expectedBatchId: string, inputSourceIds: readonly string[]): AnalysisBatch {
  const root = object(value, ["schemaVersion", "batchId", "events"]);
  if (root.schemaVersion !== 1 || root.batchId !== expectedBatchId || inputSourceIds.length > 24
    || inputSourceIds.length === 0 || new Set(inputSourceIds).size !== inputSourceIds.length) invalid();
  const remaining = new Set(inputSourceIds);
  const events = array(root.events, 24).map<EventAnalysis>(value => {
    const event = object(value, ["title", "category", "summary", "sourceIds", "facts", "implications", "disagreements", "questions", "tags", "importance"]);
    const sourceIds = strings(event.sourceIds, 24, 512);
    if (!sourceIds.length) invalid();
    sourceIds.forEach(id => { if (!remaining.delete(id)) invalid(); });
    const allowed = new Set(sourceIds);
    const statement = (value: unknown, interpretation = false) => {
      const item = object(value, interpretation ? ["text", "sourceIds", "confidence"] : ["text", "sourceIds"]);
      const references = strings(item.sourceIds, 24, 512);
      if (!references.length || references.some(id => !allowed.has(id))) invalid();
      return { text: text(item.text, 2000), sourceIds: references };
    };
    const importance = event.importance;
    if (typeof importance !== "number" || !Number.isInteger(importance) || importance < 0 || importance > 100) invalid();
    return {
      title: text(event.title, 300), category: text(event.category, 60), summary: text(event.summary, 1200),
      sourceIds, importance,
      facts: array(event.facts, 8).map(value => statement(value)),
      implications: array(event.implications, 6).map(value => {
        const sourced = statement(value, true);
        const { confidence } = object(value, ["text", "sourceIds", "confidence"]);
        if (confidence !== "low" && confidence !== "medium" && confidence !== "high") invalid();
        return { ...sourced, confidence };
      }),
      disagreements: array(event.disagreements, 6).map(value => statement(value)),
      questions: strings(event.questions, 6, 500), tags: strings(event.tags, 8, 60),
    };
  });
  if (remaining.size) invalid();
  return { schemaVersion: 1, batchId: expectedBatchId, events };
}

function invalid(): never { throw new Error("home_analysis_contract_invalid"); }
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== keys.length || keys.some(key => !Object.hasOwn(result, key))) invalid();
  return result;
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) invalid();
  return value.trim();
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value;
}
function strings(value: unknown, max: number, length: number): string[] {
  const result = array(value, max).map(value => text(value, length));
  if (new Set(result).size !== result.length) invalid();
  return result;
}
