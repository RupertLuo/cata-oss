// Boundary: Workbench Renderer left-nav hover info content; positioning belongs to Cata UI.

import type { ReactNode } from "react";

import { AnchoredInfoCard } from "../../ui/patterns/anchored-info-card/AnchoredInfoCard";
import "./nav-item-info-card.css";

export type NavItemInfoCardKind = "project" | "group" | "session";

export type NavItemInfoCardRow = {
  icon?: ReactNode;
  label: string;
  muted?: boolean;
};

export type NavItemInfoCardProps = {
  kind: NavItemInfoCardKind;
  title: string;
  icon?: ReactNode;
  rows: Array<NavItemInfoCardRow>;
  anchorRect: DOMRect | null;
  open: boolean;
};

export function NavItemInfoCard({
  anchorRect,
  icon,
  open,
  rows,
  title,
}: NavItemInfoCardProps) {
  return (
    <AnchoredInfoCard
      anchorRect={anchorRect}
      className="nav-item-info-card"
      open={open}
    >
      <div className="nav-item-info-card-title">
        {icon ? (
          <span aria-hidden="true" className="nav-item-info-card-title-icon">
            {icon}
          </span>
        ) : null}
        <span className="nav-item-info-card-title-text">{title}</span>
      </div>
      {rows.length > 0 ? (
        <div className="nav-item-info-card-rows">
          {rows.map((row, index) => (
            <div
              className={
                row.muted
                  ? "nav-item-info-card-row nav-item-info-card-row-muted"
                  : "nav-item-info-card-row"
              }
              key={`${row.label}-${index}`}
            >
              {row.icon ? (
                <span aria-hidden="true" className="nav-item-info-card-row-icon">
                  {row.icon}
                </span>
              ) : null}
              <span className="nav-item-info-card-row-label">{row.label}</span>
            </div>
          ))}
        </div>
      ) : null}
    </AnchoredInfoCard>
  );
}
