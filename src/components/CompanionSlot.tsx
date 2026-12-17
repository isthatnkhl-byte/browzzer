import React, { useEffect, useState } from "react";
import { Companion3D } from "./Companion3D";
import {
  COMPANION_PRESETS,
  type CompanionActivity,
  type CompanionVariant,
} from "../three/companionModels";
import {
  formatCompanionActivityLabel,
  getStoredCompanionVariant,
  subscribeCompanionVariant,
} from "../three/companionActivity";

export type CompanionSlotVariant = "hero" | "rail" | "dock" | "micro";
export type CompanionSlotStatus = "idle" | "running" | "waiting_user" | "error";

interface CompanionSlotProps {
  variant?: CompanionSlotVariant;
  status?: CompanionSlotStatus;
  activity?: CompanionActivity;
  companionVariant?: CompanionVariant;
  className?: string;
  onClick?: () => void;
  title?: string;
}

function resolveFallbackActivity(status: CompanionSlotStatus): CompanionActivity {
  if (status === "waiting_user") return "waiting";
  if (status === "running") return "thinking";
  return "idle";
}

export const CompanionSlot: React.FC<CompanionSlotProps> = ({
  variant = "hero",
  status = "idle",
  activity,
  companionVariant,
  className = "",
  onClick,
  title,
}) => {
  const [storedVariant, setStoredVariant] = useState<CompanionVariant>(() =>
    getStoredCompanionVariant()
  );

  useEffect(() => {
    return subscribeCompanionVariant(setStoredVariant);
  }, []);

  const activeCompanion = companionVariant ?? storedVariant;
  const activeTask = activity ?? resolveFallbackActivity(status);
  const presetMeta =
    COMPANION_PRESETS.find((p) => p.id === activeCompanion) ?? COMPANION_PRESETS[0];

  if (variant === "micro") {
    return (
      <div
        className={`companion-slot companion-slot--micro companion-status--${status} ${className}`.trim()}
        data-companion-slot="badge"
        data-companion-variant={variant}
        data-companion-status={status}
        data-companion-activity={activeTask}
        aria-label={`${presetMeta.name} companion`}
        title={title}
        onClick={onClick}
        role={onClick ? "button" : undefined}
        tabIndex={onClick ? 0 : undefined}
        onKeyDown={
          onClick
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onClick();
                }
              }
            : undefined
        }
      >
        <span
          className="companion-micro-glyph"
          style={{ color: presetMeta.accentHex }}
          aria-hidden="true"
        >
          {presetMeta.name.slice(0, 1)}
        </span>
      </div>
    );
  }

  // Hero (Chats homepage preview) and Dock (Sidebar preview) frame strictly above waist
  const pose = variant === "hero" || variant === "dock" ? "bust" : "full";
  const activityLabel = formatCompanionActivityLabel(activeTask);

  return (
    <div
      className={`companion-slot companion-slot--${variant} companion-status--${status} companion-act--${activeTask} ${onClick ? "is-clickable" : ""} ${className}`.trim()}
      data-companion-slot="active"
      data-companion-variant={variant}
      data-companion-status={status}
      data-companion-activity={activeTask}
      data-companion-character={activeCompanion}
      data-companion-pose={pose}
      aria-label={`${presetMeta.name} 3D companion (${activityLabel})`}
      title={title ?? (onClick ? "Open character profile" : undefined)}
      onClick={!onClick ? undefined : undefined}
    >
      <div
        className="companion-slot-mount"
        onClick={variant === "dock" ? onClick : undefined}
        role={onClick ? "button" : undefined}
        tabIndex={onClick ? 0 : undefined}
        onKeyDown={
          onClick
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onClick();
                }
              }
            : undefined
        }
      >
        <Companion3D
          variant={activeCompanion}
          activity={activeTask}
          pose={pose}
          interactive={variant !== "dock"}
          onAvatarClick={onClick}
          label={`${presetMeta.name} — ${activityLabel}`}
        />
      </div>
    </div>
  );
};
