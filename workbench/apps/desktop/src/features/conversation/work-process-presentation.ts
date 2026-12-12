// Boundary: Workbench Renderer-only localized projection of authoritative Runtime Items; never invents business conclusions or parses raw tool output.

import type { ItemResource, TurnState } from "../../local-backend/contracts";

export type WorkProcessStatus =
  "inProgress" | "completed" | "failed" | "cancelled" | "declined" | "unknown";

export type WorkProcessCategory =
  | "plan"
  | "analysis"
  | "research"
  | "files"
  | "operation"
  | "collaboration"
  | "review"
  | "media"
  | "narrative";

export interface WorkProcessChip {
  id: string;
  kind: "source" | "file" | "status";
  label: string;
  fullLabel: string;
}

export interface WorkProcessEvent {
  id: string;
  sourceItemIds: string[];
  category: WorkProcessCategory;
  status: WorkProcessStatus;
  title: string;
  summaryLines: string[];
  summaryOverflowLines?: string[];
  chips: WorkProcessChip[];
  chipOverflowCount: number;
  technicalItems: ItemResource[];
  compactedCount?: number;
  compactedEvents?: WorkProcessEvent[];
  mergeKey?: string;
}

export interface WorkProcessCurrent {
  label: string;
  source: "agent" | "tool" | "fallback";
  status: WorkProcessStatus;
}

export interface WorkProcessPresentation {
  current?: WorkProcessCurrent;
  events: WorkProcessEvent[];
  historyEvents: WorkProcessEvent[];
  completedCount: number;
  failedCount: number;
  completedSummary?: string;
  expandable: boolean;
}

export function presentWorkProcess({
  items,
  turnState,
}: {
  items: ItemResource[];
  showReasoning: boolean;
  turnState: TurnState;
}): WorkProcessPresentation {
  const events = items
    .map((item) => presentItem(item, turnState))
    .filter((event): event is WorkProcessEvent => event != null);
  const groupedEvents = groupThinkingRuns(groupToolRuns(events));
  const activeItem = [...items]
    .reverse()
    .find(
      (item) =>
        workProcessStatus(item, turnState) === "inProgress" &&
        isActivityItem(item),
    );
  const current =
    turnState === "inProgress"
      ? activeItem
        ? {
            label: currentActivityLabel(activeItem),
            source:
              activeItem.kind === "reasoning"
                ? ("fallback" as const)
                : ("tool" as const),
            status: "inProgress" as const,
          }
        : {
            label: "正在思考",
            source: "fallback" as const,
            status: "inProgress" as const,
          }
      : undefined;
  const operationCount = groupedEvents.reduce(
    (count, event) =>
      count +
      (event.technicalItems.length > 0 ? (event.compactedCount ?? 1) : 0),
    0,
  );
  const historyEvents = groupedEvents.filter(
    (event) => event.status !== "inProgress",
  );
  const completedCount = historyEvents.reduce(
    (count, event) => count + (event.compactedCount ?? 1),
    0,
  );
  const failedCount = historyEvents.reduce(
    (count, event) =>
      count + (event.status === "failed" ? (event.compactedCount ?? 1) : 0),
    0,
  );
  return {
    current,
    events: groupedEvents,
    historyEvents,
    completedCount,
    failedCount,
    completedSummary:
      turnState === "inProgress" || groupedEvents.length === 0
        ? undefined
        : completionLabel(turnState, operationCount),
    expandable: groupedEvents.length > 0,
  };
}

function presentItem(
  item: ItemResource,
  turnState: TurnState,
): WorkProcessEvent | null {
  const status = workProcessStatus(item, turnState);
  const base = {
    id: item.id,
    sourceItemIds: [item.id],
    status,
    technicalItems: [item],
  };

  switch (item.kind) {
    case "reasoning": {
      // Provider reasoning (including fields named summary) may contain raw model deliberation.
      // Business progress comes from commentary; keep only localized activity status here.
      return {
        ...base,
        category: "analysis",
        title: thinkingTitle(status),
        summaryLines: [],
        chips: [],
        chipOverflowCount: 0,
        technicalItems: [],
      };
    }
    case "plan":
    case "reviewMode":
    case "agentMessage":
    case "userInput":
      return null;
    case "webSearch": {
      const chipResult = webSearchChips(item);
      return {
        ...base,
        category: "research",
        title: webSearchTitle(item, status),
        summaryLines: progressSummary(item),
        ...chipResult,
        mergeKey: "webSearch",
      };
    }
    case "fileChange": {
      const fileNames = (item.fileChanges ?? []).map((change) =>
        safeBasename(change.path),
      );
      return {
        ...base,
        category: "files",
        title:
          status === "inProgress"
            ? "更新文件"
            : status === "completed"
              ? "文件已更新"
              : "文件处理未完成",
        summaryLines: fileChangeSummary(item),
        ...makeChips(item.id, "file", fileNames),
      };
    }
    case "commandExecution":
      return commandOperation(item, status);
    case "mcpToolCall":
      if (item.toolNamespace === "cata_ppt_pro") {
        const labels: Record<string, [string, string]> = {
          start: ["提交演示文稿生成", "已提交生成请求"],
          status: ["查询演示文稿进度", "已查询生成进度"],
          cancel: ["取消演示文稿生成", "已发送取消请求"],
          list_templates: ["查看演示文稿模板", "已读取模板列表"],
        };
        const label = labels[item.toolName ?? ""] ?? [
          "处理演示文稿",
          "演示文稿请求已处理",
        ];
        return genericOperation(
          item,
          status,
          "mcpToolCall",
          label[0],
          label[1],
        );
      }
      return genericOperation(
        item,
        status,
        "mcpToolCall",
        "使用外部服务",
        "外部服务已完成",
      );
    case "dynamicToolCall":
      return genericOperation(
        item,
        status,
        "dynamicToolCall",
        "执行处理",
        "处理完成",
      );
    case "collabAgentToolCall":
      return genericOperation(
        item,
        status,
        "collabAgentToolCall",
        "协作处理",
        "协作处理完成",
        "collaboration",
      );
    case "subAgentActivity":
      return {
        ...base,
        category: "collaboration",
        title:
          status === "inProgress"
            ? "协作处理中"
            : status === "completed"
              ? "协作处理完成"
              : "协作处理未完成",
        summaryLines: [],
        chips: [],
        chipOverflowCount: 0,
      };
    case "imageView":
      return {
        ...base,
        category: "media",
        title: status === "inProgress" ? "查看图片" : "已查看图片",
        summaryLines: [],
        ...makeChips(item.id, "file", [safeBasename(item.text ?? "")]),
        mergeKey: "imageView",
      };
    case "imageGeneration":
      return {
        ...base,
        category: "media",
        title: status === "inProgress" ? "正在生成图片" : "图片已生成",
        summaryLines: [],
        chips: [],
        chipOverflowCount: 0,
      };
    case "sleep":
      if (status === "completed" && (item.durationMs ?? 0) <= 5_000)
        return null;
      return {
        ...base,
        category: "operation",
        title: status === "inProgress" ? "等待任务继续" : "等待已结束",
        summaryLines: [],
        chips: [],
        chipOverflowCount: 0,
        mergeKey: "sleep",
      };
    case "hookPrompt":
    case "contextCompaction":
    case "error":
    case "unknown":
    case "userMessage":
    // Error items are rendered by ConversationTimeline's dedicated inline error
    // block, so they are intentionally excluded from the work-process timeline.
    case "error":
      return null;
  }
}

function completionLabel(turnState: TurnState, count: number): string {
  const countLabel = count > 0 ? ` · ${count} 个操作` : "";
  if (turnState === "failed") return `处理失败${countLabel}`;
  if (turnState === "interrupted") return `已取消${countLabel}`;
  return `已完成${countLabel}`;
}

function thinkingTitle(status: WorkProcessStatus): string {
  if (status === "inProgress") return "正在思考";
  if (status === "completed") return "思考完成";
  if (status === "cancelled") return "思考已取消";
  if (status === "failed") return "思考未完成";
  return "思考已结束";
}

function genericOperation(
  item: ItemResource,
  status: WorkProcessStatus,
  mergeKey: string,
  activeTitle: string,
  completedTitle: string,
  category: WorkProcessCategory = "operation",
): WorkProcessEvent {
  return {
    id: item.id,
    sourceItemIds: [item.id],
    category,
    status,
    title:
      status === "inProgress"
        ? activeTitle
        : status === "completed"
          ? completedTitle
          : "处理未完成",
    summaryLines: progressSummary(item),
    chips: [],
    chipOverflowCount: 0,
    technicalItems: [item],
    mergeKey,
  };
}

function commandOperation(
  item: ItemResource,
  status: WorkProcessStatus,
): WorkProcessEvent {
  const commandLabel = [
    commandExecutable(item.command),
    commandDescription(item),
  ]
    .filter(Boolean)
    .join(" · ");
  const prefix = commandStatusPrefix(status);
  return {
    id: item.id,
    sourceItemIds: [item.id],
    category: "operation",
    status,
    title: commandLabel ? `${prefix} ${commandLabel}` : `${prefix}命令`,
    summaryLines: progressSummary(item),
    chips: [],
    chipOverflowCount: 0,
    technicalItems: [item],
    mergeKey: "commandExecution",
  };
}

function commandStatusPrefix(status: WorkProcessStatus): string {
  if (status === "inProgress") return "正在运行";
  if (status === "completed") return "已运行";
  if (status === "failed") return "命令执行失败";
  if (status === "cancelled") return "命令已取消";
  if (status === "declined") return "命令未获批准";
  return "命令状态未知";
}

function workProcessStatus(
  item: ItemResource,
  turnState: TurnState,
): WorkProcessStatus {
  const explicit = item.activityStatus?.toLowerCase();
  if (explicit === "failed") return "failed";
  if (explicit === "declined") return "declined";
  if (explicit === "cancelled" || explicit === "canceled") return "cancelled";
  if (explicit === "completed") return "completed";
  if (explicit === "inprogress" || explicit === "in_progress")
    return "inProgress";
  if (item.state === "streaming") {
    if (turnState === "interrupted") return "cancelled";
    if (turnState === "failed") return "failed";
    return "inProgress";
  }
  return item.state === "completed" ? "completed" : "unknown";
}

function webSearchTitle(item: ItemResource, status: WorkProcessStatus): string {
  if (status === "failed" || status === "cancelled" || status === "declined")
    return "资料处理未完成";
  if (item.webSearchAction === "openPage")
    return status === "inProgress" ? "查看资料" : "已查看资料";
  if (item.webSearchAction === "findInPage")
    return status === "inProgress" ? "查找资料内容" : "已完成资料查找";
  return status === "inProgress" ? "搜索资料" : "已搜索资料";
}

function webSearchChips(
  item: ItemResource,
): Pick<WorkProcessEvent, "chips" | "chipOverflowCount"> {
  if (item.webSearchAction === "openPage") {
    return makeChips(item.id, "source", [safeHostname(item.webSearchUrl)]);
  }
  if (item.webSearchAction === "findInPage") {
    const pattern = safeInlinePattern(item.webSearchPattern)
      ? item.webSearchPattern
      : undefined;
    return makeChips(item.id, "source", [pattern]);
  }
  return makeChips(item.id, "source", item.webSearchQueries ?? []);
}

function fileChangeSummary(item: ItemResource): string[] {
  const counts = new Map<string, number>();
  for (const change of item.fileChanges ?? []) {
    counts.set(change.kind, (counts.get(change.kind) ?? 0) + 1);
  }
  const parts = [
    ["add", "新增"],
    ["update", "修改"],
    ["delete", "删除"],
  ].flatMap(([kind, label]) => {
    const count = counts.get(kind) ?? 0;
    return count > 0 ? [`${label} ${count} 个文件`] : [];
  });
  return parts.length > 0 ? [parts.join("，")] : [];
}

function progressSummary(item: ItemResource): string[] {
  const mapped = (item.progressMessages ?? [])
    .map((message) => PROGRESS_LABELS[message.trim().toLowerCase()])
    .filter((message): message is string => Boolean(message));
  return mapped.length > 0 ? [mapped.at(-1)!] : [];
}

const PROGRESS_LABELS: Record<string, string> = {
  connecting: "正在连接",
  downloading: "正在下载",
  searching: "正在检索",
};

function makeChips(
  itemId: string,
  kind: WorkProcessChip["kind"],
  values: Array<string | undefined>,
): Pick<WorkProcessEvent, "chips" | "chipOverflowCount"> {
  const labels = [
    ...new Set(
      values
        .map((value) => safeSingleLine(value))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const chips = labels.slice(0, 3).map((fullLabel, index) => ({
    id: `${itemId}-${kind}-${index}`,
    kind,
    label: clipped(fullLabel, 48),
    fullLabel,
  }));
  return {
    chips,
    chipOverflowCount: Math.max(0, labels.length - chips.length),
  };
}

function groupToolRuns(events: WorkProcessEvent[]): WorkProcessEvent[] {
  const result: WorkProcessEvent[] = [];
  let index = 0;
  while (index < events.length) {
    const first = events[index];
    if (!isCollapsibleToolEvent(first)) {
      result.push(first);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (
      end < events.length &&
      isCollapsibleToolEvent(events[end]) &&
      events[end].status === first.status
    )
      end += 1;
    const run = events.slice(index, end);
    if (run.length === 1) {
      result.push(first);
      index = end;
      continue;
    }
    const last = run.at(-1)!;
    const status = aggregateStatus(run);
    result.push({
      id: `tools-${first.id}-${last.id}`,
      sourceItemIds: run.flatMap((event) => event.sourceItemIds),
      category: groupedToolCategory(run),
      status,
      title: groupedToolTitle(run, status),
      summaryLines: [],
      chips: [],
      chipOverflowCount: 0,
      technicalItems: run.flatMap((event) => event.technicalItems),
      compactedCount: run.length,
      compactedEvents: run,
    });
    index = end;
  }
  return result;
}

function groupThinkingRuns(events: WorkProcessEvent[]): WorkProcessEvent[] {
  const result: WorkProcessEvent[] = [];
  let index = 0;
  while (index < events.length) {
    const first = events[index];
    if (first.category !== "analysis") {
      result.push(first);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (
      end < events.length &&
      events[end].category === "analysis" &&
      events[end].status === first.status
    )
      end += 1;
    const run = events.slice(index, end);
    if (run.length === 1) {
      result.push(first);
      index = end;
      continue;
    }
    const status = aggregateStatus(run);
    result.push({
      id: `thinking-${first.id}-${run.at(-1)!.id}`,
      sourceItemIds: run.flatMap((event) => event.sourceItemIds),
      category: "analysis",
      status,
      title: thinkingTitle(status),
      summaryLines: [],
      chips: [],
      chipOverflowCount: 0,
      technicalItems: [],
      compactedCount: run.length,
      compactedEvents: run,
    });
    index = end;
  }
  return result;
}

function isActivityItem(item: ItemResource): boolean {
  return (
    item.kind === "reasoning" ||
    item.kind === "webSearch" ||
    item.kind === "commandExecution" ||
    item.kind === "fileChange" ||
    item.kind === "mcpToolCall" ||
    item.kind === "dynamicToolCall" ||
    item.kind === "collabAgentToolCall" ||
    item.kind === "subAgentActivity" ||
    item.kind === "imageView" ||
    item.kind === "imageGeneration" ||
    item.kind === "sleep"
  );
}

function currentActivityLabel(item: ItemResource): string {
  switch (item.kind) {
    case "reasoning":
      return "正在思考";
    case "webSearch":
      return currentSearchLabel(item);
    case "commandExecution": {
      const executable = commandExecutable(item.command);
      const description = commandDescription(item);
      const commandLabel = [executable, description]
        .filter(Boolean)
        .join(" · ");
      return commandLabel ? `正在运行 ${commandLabel}` : "正在运行命令";
    }
    case "fileChange": {
      const file = [...(item.fileChanges ?? [])]
        .reverse()
        .map((change) => safeBasename(change.path))
        .find(Boolean);
      return file ? `正在修改 ${clipped(file, 48)}` : "正在修改文件";
    }
    case "mcpToolCall":
    case "dynamicToolCall":
    case "collabAgentToolCall": {
      const tool = safeSingleLine(item.toolName ?? item.toolNamespace);
      return tool ? `正在调用 ${clipped(tool, 48)}` : "正在调用工具";
    }
    case "subAgentActivity":
      return "正在协作处理";
    case "imageView":
      return "正在查看图片";
    case "imageGeneration":
      return "正在生成图片";
    case "sleep":
      return "正在等待任务继续";
    default:
      return "正在思考";
  }
}

function currentSearchLabel(item: ItemResource): string {
  if (item.webSearchAction === "openPage") {
    const hostname = safeHostname(item.webSearchUrl);
    return hostname ? `正在查看 ${hostname}` : "正在查看网页";
  }
  if (item.webSearchAction === "findInPage") {
    const pattern = safeSingleLine(item.webSearchPattern);
    return pattern ? `正在查找「${clipped(pattern, 48)}」` : "正在页内查找";
  }
  const query =
    [...(item.webSearchQueries ?? [])]
      .reverse()
      .map((value) => safeSingleLine(value))
      .find(Boolean) ?? safeSingleLine(item.text);
  return query ? `正在搜索「${clipped(query, 48)}」` : "正在搜索资料";
}

function commandExecutable(command: string | undefined): string | undefined {
  const normalized = safeSingleLine(command);
  if (!normalized) return undefined;
  const first = normalized.startsWith('"')
    ? normalized.slice(1).split('"', 1)[0]
    : normalized.split(/\s+/, 1)[0];
  const basename = safeBasename(first)?.replace(/\.exe$/i, "");
  if (!basename) return undefined;
  if (/^(pwsh|powershell)$/i.test(basename)) return "PowerShell";
  return clipped(basename, 32);
}

function commandDescription(item: ItemResource): string | undefined {
  const pptPro = pptProCommandDescription(item.command);
  if (pptPro) return pptPro;
  const action = item.details
    ?.filter((detail) => detail.label === "Action")
    .map((detail) => localizedCommandAction(detail.value))
    .find(Boolean);
  if (action) return clipped(action, 64);

  const command = safeSingleLine(item.command);
  if (!command) return undefined;
  const firstTokenEnd = command.startsWith('"')
    ? command.indexOf('"', 1) + 1
    : command.search(/\s/);
  if (firstTokenEnd <= 0) return undefined;
  let remainder = command.slice(firstTokenEnd).trim();
  remainder = remainder.replace(/^(?:-NoProfile\s+)?-Command\s+/i, "");
  remainder = remainder.replace(/^['"]|['"]$/g, "").trim();
  return remainder ? clipped(remainder, 64) : undefined;
}

function pptProCommandDescription(
  command: string | undefined,
): string | undefined {
  const value = safeSingleLine(command)?.toLowerCase();
  if (!value || !value.includes("catalyst_ppt_engine.py")) return undefined;
  if (value.includes("source-analysis-cache lookup")) return "检查原稿解析缓存";
  if (value.includes("source-analysis-cache store")) return "保存原稿解析缓存";
  if (
    value.includes("pptx-intake") ||
    value.includes("template-fill analyze")
  ) {
    return "解析原稿结构";
  }
  if (value.includes("revision-manifest-gate")) return "核对局部修改范围";
  if (value.includes("author-page") && value.includes(" begin"))
    return "准备当前页面";
  if (value.includes("author-page") && value.includes(" freeze"))
    return "冻结页面候选";
  if (value.includes("author-page") && value.includes(" reopen"))
    return "重新打开当前页面";
  if (value.includes("author-page") && value.includes(" complete"))
    return "签发页面完成回执";
  if (value.includes("execution-event") && value.includes(" render"))
    return "记录页面渲染";
  if (value.includes("execution-event") && value.includes(" review"))
    return "记录页面复核";
  if (value.includes("template-fill apply")) return "应用原生页面修改";
  if (value.includes("template-fill validate")) return "校验原生页面修改";
  if (value.includes("refinement-closeout")) return "执行最终导出与质量检查";
  if (value.includes("workflow-timing")) return "记录真实阶段耗时";
  return "执行 PPT Pro 处理";
}

function localizedCommandAction(value: string): string | undefined {
  const action = safeSingleLine(value);
  if (!action || action === "other command action") return undefined;
  const list = action.match(/^list files(?: in (.+))?$/i);
  if (list) return list[1] ? `列出 ${list[1]} 文件` : "列出文件";
  const read = action.match(/^read .+ at (.+)$/i);
  if (read) return `读取 ${read[1]}`;
  const search = action.match(/^search (.+?)(?: in (.+))?$/i);
  if (search)
    return search[2]
      ? `在 ${search[2]} 搜索 ${search[1]}`
      : `搜索 ${search[1]}`;
  return action;
}

function isCollapsibleToolEvent(event: WorkProcessEvent): boolean {
  return (
    event.technicalItems.length > 0 &&
    event.technicalItems.every(
      (item) =>
        item.kind === "webSearch" ||
        item.kind === "fileChange" ||
        item.kind === "commandExecution" ||
        item.kind === "mcpToolCall" ||
        item.kind === "dynamicToolCall" ||
        item.kind === "collabAgentToolCall" ||
        item.kind === "subAgentActivity" ||
        item.kind === "imageView" ||
        item.kind === "sleep",
    )
  );
}

function aggregateStatus(events: WorkProcessEvent[]): WorkProcessStatus {
  const statuses = new Set(events.map((event) => event.status));
  if (statuses.has("failed")) return "failed";
  if (statuses.has("inProgress")) return "inProgress";
  if (statuses.has("cancelled")) return "cancelled";
  if (statuses.has("declined")) return "declined";
  if (statuses.has("unknown")) return "unknown";
  return "completed";
}

function groupedToolCategory(events: WorkProcessEvent[]): WorkProcessCategory {
  const categories = new Set(events.map((event) => event.category));
  return categories.size === 1 ? events[0].category : "operation";
}

function groupedToolTitle(
  events: WorkProcessEvent[],
  status: WorkProcessStatus,
): string {
  const kinds = new Set(
    events.flatMap((event) => event.technicalItems.map((item) => item.kind)),
  );
  const active = status === "inProgress";
  const incomplete =
    status === "failed" ||
    status === "cancelled" ||
    status === "declined" ||
    status === "unknown";

  if (kinds.size === 1 && kinds.has("webSearch")) {
    return active
      ? "正在搜索资料"
      : incomplete
        ? "资料搜索未完成"
        : `已搜索 ${events.length} 项资料`;
  }
  if (kinds.size === 1 && kinds.has("commandExecution")) {
    return active
      ? "正在运行命令"
      : incomplete
        ? "命令运行未完成"
        : `运行了 ${events.length} 个命令`;
  }
  if (kinds.size === 1 && kinds.has("fileChange")) {
    const fileCount =
      events.reduce(
        (count, event) =>
          count +
          event.technicalItems.reduce(
            (itemCount, item) =>
              itemCount +
              (item.kind === "fileChange"
                ? (item.fileChanges?.length ?? 0)
                : 0),
            0,
          ),
        0,
      ) || events.length;
    return active
      ? "正在更新文件"
      : incomplete
        ? "文件更新未完成"
        : `更新了 ${fileCount} 个文件`;
  }
  if (kinds.size === 1 && kinds.has("imageView")) {
    return active
      ? "正在查看图片"
      : incomplete
        ? "图片查看未完成"
        : `查看了 ${events.length} 张图片`;
  }
  if (
    [...kinds].every(
      (kind) =>
        kind === "mcpToolCall" ||
        kind === "dynamicToolCall" ||
        kind === "collabAgentToolCall" ||
        kind === "subAgentActivity",
    )
  ) {
    return active
      ? "正在调用工具"
      : incomplete
        ? "工具调用未完成"
        : `调用了 ${events.length} 个工具`;
  }
  return active
    ? `正在执行 ${events.length} 项工具操作`
    : incomplete
      ? `${events.length} 项工具操作未完成`
      : `完成了 ${events.length} 项工具操作`;
}

function limitedSummary(parts: Array<string | undefined>): string[] {
  return limitedSummaryWithOverflow(parts).visible;
}

function limitedSummaryWithOverflow(
  parts: Array<string | undefined>,
  preferLatest = false,
): {
  overflow: string[];
  visible: string[];
} {
  const normalized = parts.map((part) => safeSingleLine(part)).filter(Boolean);
  if (preferLatest) {
    const visible: string[] = [];
    let firstVisibleIndex = normalized.length;
    let remaining = 520;
    for (let index = normalized.length - 1; index >= 0; index -= 1) {
      if (visible.length >= 5 || remaining <= 0) break;
      const part = normalized[index];
      const next = clipped(part, remaining);
      if (!next) break;
      visible.unshift(next);
      firstVisibleIndex = index;
      remaining -= next.length;
      if (next !== part) break;
    }
    return {
      overflow: normalized.slice(0, firstVisibleIndex),
      visible,
    };
  }
  const visible: string[] = [];
  const overflow: string[] = [];
  let remaining = 520;
  for (let index = 0; index < normalized.length; index += 1) {
    if (visible.length >= 5 || remaining <= 0) {
      overflow.push(...normalized.slice(index));
      break;
    }
    const part = normalized[index];
    const next = clipped(part, remaining);
    if (next) visible.push(next);
    remaining -= next.length;
    if (next !== part) {
      overflow.push(part, ...normalized.slice(index + 1));
      break;
    }
  }
  return { overflow, visible };
}

function splitVisibleText(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split(/\n{2,}|\n(?=\s*(?:[-*]|\d+\.))/)
    .map((part) => part.replace(/^\s*(?:#{1,6}|[-*]|\d+\.)\s*/g, ""));
}

function splitProgressText(text: string | undefined): string[] {
  return splitVisibleText(text).flatMap((part) => {
    const sentences = part.match(/[^。！？；]+[。！？；]?/g);
    return sentences?.map((sentence) => sentence.trim()).filter(Boolean) ?? [];
  });
}

function localizedNarrativeLines(text: string | undefined): string[] {
  const localized = splitProgressText(text)
    .map((part) => localizedNarrativeLine(part))
    .filter((part): part is string => Boolean(part));
  return [...new Set(localized)];
}

function localizedNarrativeLine(value: string): string | undefined {
  const normalized = safeSingleLine(value);
  if (!normalized) return undefined;
  if (isPrimarilyChinese(normalized)) return normalized;
  if (!/[a-z]/i.test(normalized)) return undefined;

  const english = normalized.toLowerCase();
  for (const rule of ENGLISH_NARRATIVE_RULES) {
    if (rule.pattern.test(english)) return rule.summary;
  }
  return undefined;
}

function isPrimarilyChinese(value: string): boolean {
  const hanCount = value.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  const latinCount = value.match(/[a-z]/gi)?.length ?? 0;
  return hanCount > 0 && hanCount * 2 >= latinCount;
}

const ENGLISH_NARRATIVE_RULES: Array<{ pattern: RegExp; summary: string }> = [
  {
    pattern:
      /\b(?:skill(?:'s)?|references?|instructions?|workflows?|guidelines?|templates?|requirements?|formats?)\b/,
    summary: "正在读取任务规范与参考资料",
  },
  {
    pattern:
      /\b(?:write|writing|draft|drafting|generate|generating|compose|composing|create|creating|prepare|preparing|build|building)\b[\s\S]*\b(?:report|document|memo|deck|presentation|spreadsheet|workbook|deliverable|output)\b/,
    summary: "正在整理并生成交付内容",
  },
  {
    pattern:
      /\b(?:search|searching|research|researching|collect|collecting|gather|gathering|browse|browsing|source|sourcing)\b/,
    summary: "正在收集并核验相关资料",
  },
  {
    pattern:
      /\b(?:verify|verifying|validate|validating|confirm|confirming|check|checking|cross-check|cross-checking|reconcile|reconciling)\b/,
    summary: "正在核验关键信息与数据",
  },
  {
    pattern:
      /\b(?:analyze|analysing|analyzing|assess|assessing|compare|comparing|evaluate|evaluating|calculate|calculating|model|modeling|modelling|understand|examining|examine|identify|identifying)\b/,
    summary: "正在分析并整理关键信息",
  },
  {
    pattern:
      /\b(?:read|reading|load|loading|open|opening|inspect|inspecting|parse|parsing|extract|extracting)\b[\s\S]*\b(?:files?|documents?|data|datasets?)\b/,
    summary: "正在读取并整理相关文件",
  },
  {
    pattern:
      /\b(?:run|running|execute|executing|process|processing)\b[\s\S]*\b(?:tools?|commands?|scripts?|steps?|tasks?)\b/,
    summary: "正在执行必要的处理步骤",
  },
];

function safeSingleLine(value: string | undefined): string {
  return (value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function safeBasename(value: string): string | undefined {
  const normalized = safeSingleLine(value)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!normalized) return undefined;
  return normalized.split("/").at(-1) || undefined;
}

function safeHostname(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.hostname
      : undefined;
  } catch {
    return undefined;
  }
}

function safeInlinePattern(value: string | undefined): boolean {
  const normalized = safeSingleLine(value);
  return (
    Boolean(normalized) &&
    normalized.length <= 80 &&
    !/[{}[\]\\/]|:\/\//.test(normalized)
  );
}

function clipped(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  return value.length <= maximum
    ? value
    : `${value.slice(0, Math.max(1, maximum - 1)).trimEnd()}…`;
}
