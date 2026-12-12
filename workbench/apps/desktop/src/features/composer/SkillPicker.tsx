// Boundary: shared Composer skill selection.

import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { CapabilityResource, SkillReference } from "../../local-backend/contracts";
import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { skillDisplayName } from "./skill-presentation";

export function SkillPicker({
  capabilities,
  disabled = false,
  lockedSkillIds = [],
  onChange,
  onOpenChange = () => undefined,
  open = false,
  selected,
}: {
  capabilities: CapabilityResource[];
  disabled?: boolean;
  lockedSkillIds?: string[];
  onChange: (skills: SkillReference[]) => void;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
  selected: SkillReference[];
}) {
  const [query, setQuery] = useState("");
  const skills = capabilities.filter((capability) => capability.kind === "skill");
  const selectedIds = new Set(selected.map((skill) => `${skill.id}@${skill.version}`));
  const lockedIds = new Set(lockedSkillIds);
  const visibleSkills = useMemo(() => skills
    .filter((skill) => {
      const needle = query.trim().toLocaleLowerCase();
      return !needle
        || skill.id.toLocaleLowerCase().includes(needle)
        || skillDisplayName(skill.id).toLocaleLowerCase().includes(needle);
    })
    .sort((left, right) => {
      const leftSelected = selectedIds.has(`${left.id}@${left.version}`);
      const rightSelected = selectedIds.has(`${right.id}@${right.version}`);
      return Number(rightSelected) - Number(leftSelected);
    }), [query, selectedIds, skills]);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  return (
    <CatalystPopover.Root onOpenChange={onOpenChange} open={open}>
      <span className="skill-picker">
      <CatalystPopover.Trigger
        aria-expanded={open}
        aria-label={selected.length ? `技能，已选 ${selected.length} 个` : "技能"}
        className="composer-control-pill"
        disabled={disabled}
      >
        <Sparkles aria-hidden="true" size={15} />
        <span>技能</span>
        {selected.length ? <b className="skill-picker-count">{selected.length}</b> : null}
      </CatalystPopover.Trigger>
      <CatalystPopover.Portal>
        <CatalystPopover.Positioner align="start" side="top" sideOffset={8}>
          <CatalystPopover.Popup aria-label="技能" className="skill-picker-menu">
        <div className="skill-picker-header">
          <CatalystPopover.Title render={<strong />}>本次使用的技能</CatalystPopover.Title>
          <input
            aria-label="搜索技能"
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="搜索技能…"
            type="search"
            value={query}
          />
        </div>
        {visibleSkills.length ? (
          visibleSkills.map((skill) => {
            const key = `${skill.id}@${skill.version}`;
            return (
              <label key={key} title={skill.id}>
                <input
                  aria-label={skill.id}
                  checked={selectedIds.has(key)}
                  disabled={disabled || lockedIds.has(skill.id)}
                  onChange={(event) => {
                    onChange(
                      event.currentTarget.checked
                        ? [...selected, { id: skill.id, version: skill.version }]
                        : selected.filter(
                            (candidate) =>
                              candidate.id !== skill.id || candidate.version !== skill.version,
                          ),
                    );
                  }}
                  type="checkbox"
                />
                <span>{skillDisplayName(skill.id)}</span>
              </label>
            );
          })
        ) : (
          <span className="muted">{skills.length ? "没有匹配的技能" : "没有可用的技能"}</span>
        )}
          </CatalystPopover.Popup>
        </CatalystPopover.Positioner>
      </CatalystPopover.Portal>
    </span>
    </CatalystPopover.Root>
  );
}
