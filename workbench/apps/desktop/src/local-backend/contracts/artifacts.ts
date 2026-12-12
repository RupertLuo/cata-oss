// Boundary: artifacts contracts for authenticated Cata Local Backend resources.

import type { SkillReference } from "./conversation";

export type LauncherInputKind = "text" | "longText" | "select" | "yearRange";

export interface LauncherInputOption {
  value: string;
  label: string;
  description: string | null;
}

export interface LauncherInputField {
  id: string;
  label: string;
  kind: LauncherInputKind;
  required: boolean;
  placeholder: string | null;
  helpText: string | null;
  defaultValue: string | null;
  options: LauncherInputOption[];
  minimum: number | null;
  maximum: number | null;
}

export interface LauncherDefinition {
  id: string;
  version: string;
  label: string;
  description: string;
  promptTemplate: string;
  inputFields: LauncherInputField[];
  defaultSkill: SkillReference | null;
  allowedArtifactKinds: string[];
  outputFormat: string;
  available: boolean;
  unavailableCode: string | null;
}

export interface LauncherListResource {
  data: LauncherDefinition[];
}

export interface ArtifactProvenance {
  threadId: string;
  turnId: string;
  quickstartId: string | null;
  configVersion: string | null;
  skillReleases: string[];
}

export interface ArtifactResource {
  id: string;
  digest: string;
  name: string;
  size: number;
  mimeType: string;
  materializedPath: string;
  sourceRelativePath: string;
  captureKind: "autoCreated" | "explicitModified" | "legacyImported";
  completionStatus: "complete" | "incomplete";
  provenance: ArtifactProvenance;
  createdAt: number;
  finalizedAt: number;
}

export interface ArtifactListResource {
  data: ArtifactResource[];
}

export interface ArtifactContentResource {
  artifactId: string;
  digest: string;
  mimeType: string;
  contentBase64: string;
}
