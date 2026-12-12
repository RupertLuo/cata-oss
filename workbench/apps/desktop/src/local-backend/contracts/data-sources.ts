export interface TaskDataSourceSelection {
  marketData: boolean;
  webSearch: boolean;
  research: boolean;
  disabledMcpServers: string[];
}
export interface TaskDataSourceResource {
  revision: number;
  selection: TaskDataSourceSelection;
}
export const defaultDataSources = (): TaskDataSourceSelection => ({
  marketData: true,
  webSearch: true,
  research: true,
  disabledMcpServers: [],
});
export function decodeTaskDataSources(value: unknown): TaskDataSourceResource {
  const data = value as TaskDataSourceResource;
  if (
    !data ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 0 ||
    !data.selection ||
    ![
      data.selection.marketData,
      data.selection.webSearch,
      data.selection.research,
    ].every((v) => typeof v === "boolean") ||
    !Array.isArray(data.selection.disabledMcpServers) ||
    data.selection.disabledMcpServers.length > 64 ||
    data.selection.disabledMcpServers.some(
      (v) => typeof v !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(v),
    )
  )
    throw new Error("Invalid task data-source response");
  return data;
}
