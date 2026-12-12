import { decodeStableError, type AppFailure } from "../local-backend/app-failure";

export type ProjectRootInspection =
  | { status: "available"; root: string }
  | { status: "unavailable"; failure: AppFailure };

export async function inspectProjectRoot(root: string): Promise<ProjectRootInspection> {
  if (!window.catalystDesktop?.inspectProjectRoot) {
    return unavailable({
      code: "project_root_inspection_unavailable",
      message: "Project root inspection is unavailable.",
    });
  }
  const result = await window.catalystDesktop.inspectProjectRoot(root);
  if (result.status === "available") return result;
  return unavailable(result);
}

function unavailable(result: {
  code: string;
  message?: string;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}): ProjectRootInspection {
  return {
    status: "unavailable",
    failure: decodeStableError({
      code: result.code,
      message: result.message ?? "The project root is unavailable.",
      action: "重新定位项目文件夹，或恢复该目录的访问权限。",
      retryable: true,
      diagnostic: result.diagnostic,
    }),
  };
}
