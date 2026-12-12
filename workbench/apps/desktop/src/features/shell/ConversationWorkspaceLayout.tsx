// Boundary: presentation-only three-region conversation workspace assembly.

import { useEffect, useState, type ReactNode } from "react";

import {
  DockedPanelLayout,
  DockedPanelMain,
} from "../../ui/patterns/docked-panel/DockedPanel";
import "./ConversationWorkspaceLayout.css";

export interface ConversationWorkspaceLayoutProps {
  auxiliary: ReactNode;
  explorer: ReactNode;
  main: ReactNode;
  preferredCompactOverlay?: "auxiliary" | "explorer";
}

export function ConversationWorkspaceLayout({
  auxiliary,
  explorer,
  main,
  preferredCompactOverlay = "explorer",
}: ConversationWorkspaceLayoutProps) {
  const [compact, setCompact] = useState(() => window.innerWidth < 980);
  useEffect(() => {
    const update = () => setCompact(window.innerWidth < 980);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const auxiliaryObscured = Boolean(
    explorer && preferredCompactOverlay !== "auxiliary",
  );
  const explorerObscured = Boolean(
    auxiliary && preferredCompactOverlay !== "explorer",
  );

  const auxiliarySurface = compact && auxiliary ? (
    <div
      className={`conversation-workspace-overlay is-auxiliary${
        auxiliaryObscured ? " is-obscured" : ""
      }`}
      data-catalyst-native-surface-hidden={
        auxiliaryObscured ? "true" : undefined
      }
      data-testid="auxiliary-overlay"
    >
      {auxiliary}
    </div>
  ) : auxiliary;
  const explorerSurface = compact && explorer ? (
    <div
      className={`conversation-workspace-overlay is-explorer${
        explorerObscured ? " is-obscured" : ""
      }`}
      data-catalyst-native-surface-hidden={
        explorerObscured ? "true" : undefined
      }
      data-testid="explorer-overlay"
    >
      {explorer}
    </div>
  ) : explorer;

  // Keep the conversation DOM and its scroll owner alive across width changes.
  return (
    <DockedPanelLayout className={`conversation-workspace-layout${compact ? " is-compact" : ""}`}>
      <DockedPanelMain>
        <DockedPanelLayout className="conversation-workspace-working-region">
          <DockedPanelMain>{main}</DockedPanelMain>
          {auxiliarySurface}
        </DockedPanelLayout>
      </DockedPanelMain>
      {explorerSurface}
    </DockedPanelLayout>
  );
}
