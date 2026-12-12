import type {
  LauncherProductDefinition,
  LauncherYearRangeParameter,
} from "./launcher-catalog";

export interface LauncherYearRange {
  start: number;
  end: number;
}

export type LauncherValue = string | LauncherYearRange;
export type LauncherValues = Record<string, LauncherValue>;

type LauncherModelDefinition = LauncherProductDefinition;

interface ModelParameter {
  id: string;
  title: string;
  kind: "text" | "select" | "yearRange";
  required: boolean;
  defaultValue: string | null;
  minimum: number | null;
  maximum: number | null;
  options: Array<{ id: string; label: string; disabled: boolean }>;
}

export function initialLauncherValues(launcher: LauncherModelDefinition): LauncherValues {
  return Object.fromEntries(parametersOf(launcher).map((parameter) => [
    parameter.id,
    parameter.kind === "yearRange"
      ? normalizeYearRange(parameter, parseYearRange(parameter.defaultValue))
      : parameter.defaultValue ?? (parameter.kind === "select" ? parameter.options[0]?.id ?? "" : ""),
  ]));
}

export function validateLauncherValues(
  launcher: LauncherModelDefinition,
  values: LauncherValues,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const parameter of parametersOf(launcher)) {
    const value = values[parameter.id];
    if (parameter.kind === "select") {
      const option = typeof value === "string"
        ? parameter.options.find((candidate) => candidate.id === value && !candidate.disabled)
        : undefined;
      if (parameter.required && !option) errors[parameter.id] = `请选择${parameter.title}`;
      continue;
    }
    if (parameter.kind === "yearRange") {
      if (parameter.required && !isYearRange(value)) errors[parameter.id] = `请选择${parameter.title}`;
      continue;
    }
    if (parameter.required && (typeof value !== "string" || !value.trim())) {
      errors[parameter.id] = `请填写${parameter.title}`;
    }
  }
  return errors;
}

export function selectedValueLines(
  launcher: LauncherModelDefinition,
  values: LauncherValues,
): string[] {
  return parametersOf(launcher).flatMap((parameter) => {
    const value = values[parameter.id];
    if (parameter.kind === "yearRange") {
      const range = normalizeYearRange(parameter, isYearRange(value) ? value : undefined);
      return [`${parameter.title}: ${range.start}-${range.end}`];
    }
    if (typeof value !== "string" || !value.trim()) return [];
    if (parameter.kind === "select") {
      const option = parameter.options.find(
        (candidate) => candidate.id === value && !candidate.disabled,
      );
      return option ? [`${parameter.title}: ${option.label}`] : [];
    }
    return [`${parameter.title}: ${value.trim()}`];
  });
}

function parametersOf(launcher: LauncherModelDefinition): ModelParameter[] {
  return launcher.parameters.map((parameter) => parameter.kind === "select" ? {
    id: parameter.id,
    title: parameter.title,
    kind: parameter.kind,
    required: true,
    defaultValue: parameter.defaultValue,
    minimum: null,
    maximum: null,
    options: parameter.options.map((option) => ({
      id: option.id,
      label: option.label,
      disabled: Boolean(option.disabled),
    })),
  } : yearRangeParameter(parameter));
}

function yearRangeParameter(parameter: LauncherYearRangeParameter): ModelParameter {
  return {
    id: parameter.id,
    title: parameter.title,
    kind: parameter.kind,
    required: true,
    defaultValue: parameter.defaultValue,
    minimum: parameter.minimum,
    maximum: parameter.maximum,
    options: [],
  };
}

function parseYearRange(value: string | null): LauncherYearRange | undefined {
  const match = value?.match(/^\s*(\d{4})\s*[-–—]\s*(\d{4})\s*$/);
  return match ? { start: Number(match[1]), end: Number(match[2]) } : undefined;
}

function normalizeYearRange(
  parameter: Pick<ModelParameter, "minimum" | "maximum">,
  value?: LauncherYearRange,
): LauncherYearRange {
  const minimum = parameter.minimum ?? 2000;
  const maximum = parameter.maximum ?? 2030;
  let start = value?.start ?? minimum;
  let end = value?.end ?? maximum;
  if (start > end) [start, end] = [end, start];
  return {
    start: Math.max(minimum, Math.min(maximum, start)),
    end: Math.max(minimum, Math.min(maximum, end)),
  };
}

function isYearRange(value: LauncherValue | undefined): value is LauncherYearRange {
  return typeof value === "object"
    && Number.isFinite(value.start)
    && Number.isFinite(value.end);
}
