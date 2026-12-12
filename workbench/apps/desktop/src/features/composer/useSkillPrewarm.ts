// Boundary: tracks best-effort Skill preparation without owning draft or locked-Skill selection.

import { useCallback, useRef, useState } from "react";
import type { SkillReference } from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

type PrewarmState = "idle" | "preparing" | "ready" | AppFailure;

export function useSkillPrewarm(
  onPrewarm: (skills: SkillReference[]) => Promise<void>,
) {
  const [prewarm, setPrewarm] = useState<PrewarmState>("idle");
  const prewarmGeneration = useRef(0);
  const prewarmSkills = useCallback(
    (skills: SkillReference[]) => {
      const generation = ++prewarmGeneration.current;
      if (skills.length === 0) {
        setPrewarm("idle");
        return;
      }
      setPrewarm("preparing");
      void onPrewarm(skills).then(
        () => {
          if (prewarmGeneration.current === generation) setPrewarm("ready");
        },
        (error: unknown) => {
          // error-policy: best-effort Skill prewarming reports inline status and leaves the Composer usable
          recordBestEffortFailure("composer.skill.prewarm", error);
          if (prewarmGeneration.current === generation)
            setPrewarm(prewarmFailure(error));
        },
      );
    },
    [onPrewarm],
  );
  return { prewarm, prewarmSkills };
}

function prewarmFailure(error: unknown): AppFailure {
  return toAppFailure(error, {
    status: null,
    code: "private_skill_authorization_unavailable",
    message: "The selected Skill could not be prepared.",
    action: "Reconnect the Runtime and retry preparing the Skill.",
    retryable: true,
    diagnostic: null,
  });
}
