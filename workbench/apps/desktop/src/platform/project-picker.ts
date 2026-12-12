// Boundary: Workbench Renderer adapter for allowlisted native project-directory dialogs.

import { decodeStableError } from "../local-backend/app-failure";
import { LocalApiError } from "../local-backend/local-api-error";

interface NativeProjectFailure {
  status: "failed";
  code: string;
  message?: string;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

type DirectoryDialog = (
  options: { directory: true; multiple: false },
) => Promise<string | string[] | null | NativeProjectFailure>;

export async function pickProjectDirectory(
  dialog: DirectoryDialog = () => window.catalystDesktop.pickProjectDirectory(),
): Promise<{ root: string; suggestedName: string } | null> {
  const selected = await dialog({ directory: true, multiple: false });
  if (selected && !Array.isArray(selected) && typeof selected === "object") {
    throw projectPickerFailure(selected, "directory_pick_failed");
  }
  if (typeof selected !== "string") return null;
  return describeProjectDirectory(selected);
}

type CreateDirectoryDialog = () => Promise<
  | { status: "created"; root: string }
  | { status: "cancelled" }
  | NativeProjectFailure
>;

export async function createProjectDirectory(
  dialog: CreateDirectoryDialog = () => window.catalystDesktop.createProjectDirectory(),
): Promise<{ root: string; suggestedName: string } | null> {
  const result = await dialog();
  if (result.status === "cancelled") return null;
  if (result.status === "failed") {
    throw projectPickerFailure(result, "project_directory_create_failed");
  }
  return describeProjectDirectory(result.root);
}

function projectPickerFailure(
  result: NativeProjectFailure,
  fallbackCode: string,
): LocalApiError {
  return new LocalApiError(0, decodeStableError({
    code: result.code || fallbackCode,
    message: result.message ?? result.code ?? "The project directory operation failed.",
    action: "Retry the project directory operation.",
    retryable: true,
    diagnostic: result.diagnostic,
  }));
}

function describeProjectDirectory(root: string): { root: string; suggestedName: string } {
  const segments = root.split(/[\\/]/).filter(Boolean);
  return {
    root,
    suggestedName: segments.at(-1) ?? "Project",
  };
}
