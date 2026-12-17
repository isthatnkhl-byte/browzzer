import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Companion3D } from "./Companion3D";
import {
  COMPANION_ANIMATION_SETS,
  COMPANION_PRESETS,
  type CompanionActivity,
  type CompanionVariant,
} from "../three/companionModels";
import {
  formatCompanionActivityLabel,
  setStoredCompanionVariant,
} from "../three/companionActivity";
import { IconCheck, IconClose } from "./Icons";

interface CompanionProfileModalProps {
  open: boolean;
  activeVariant: CompanionVariant;
  onClose: () => void;
}

const ANIMATION_DESCRIPTIONS: Record<CompanionActivity, string> = {
  idle: "Upright neutral standing posture with subtle breathing and cursor eye tracking.",
  greet: "Character wave and friendly welcome pose.",
  thinking: "Chin-ponder gesture synced to live reasoning and thought streams.",
  searching: "Magnifying glass sweep active during web and memory search.",
  reading: "Open book with turning pages active while reading or analyzing sources.",
  typing: "Mechanical keyboard strokes active while writing text, UI inputs, or files.",
  waiting: "Attentive pause posture waiting for your input or verification.",
  celebrate: "Joyful completion cheer and hop.",
};

export const CompanionProfileModal: React.FC<CompanionProfileModalProps> = ({
  open,
  activeVariant,
  onClose,
}) => {
  const [selectedVariant, setSelectedVariant] = useState<CompanionVariant>(activeVariant);
  const [previewAnim, setPreviewAnim] = useState<CompanionActivity>("idle");
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      setSelectedVariant(activeVariant);
      setPreviewAnim("idle");
    }
  }, [open, activeVariant]);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("browzzer:modal-overlay", { detail: { open: true } }));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.dispatchEvent(new CustomEvent("browzzer:modal-overlay", { detail: { open: false } }));
    };
  }, [open]);

  if (!open) return null;

  const currentMeta =
    COMPANION_PRESETS.find((p) => p.id === selectedVariant) ?? COMPANION_PRESETS[0];

  const modalNode = (
    <div
      className="companion-profile-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Companion character profile"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div className="companion-profile-modal">
        <div className="companion-profile-header">
          <div>
            <h2>Companion profile</h2>
            <p>Select your active 3D companion and preview task animations.</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close character profile"
            onClick={onClose}
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="companion-profile-body">
          {/* Left Interactive 3D Inspection Stage */}
          <div className="companion-profile-stage-col">
            <div className="companion-profile-stage">
              <Companion3D
                variant={selectedVariant}
                activity={previewAnim}
                pose="full"
                interactive
                label={`${currentMeta.name} — ${formatCompanionActivityLabel(previewAnim)}`}
              />
            </div>

            <div className="companion-profile-anim-caption">
              <strong>{formatCompanionActivityLabel(previewAnim)}</strong>
              <span>{ANIMATION_DESCRIPTIONS[previewAnim]}</span>
            </div>

            <div className="companion-profile-anim-row" role="group" aria-label="Preview animations">
              {COMPANION_ANIMATION_SETS.map((anim) => (
                <button
                  key={anim.id}
                  type="button"
                  className={`studio-anim-chip ${previewAnim === anim.id ? "active" : ""}`}
                  onClick={() => setPreviewAnim(anim.id)}
                >
                  {anim.label}
                </button>
              ))}
            </div>
          </div>

          {/* Right Character Roster & Selection */}
          <div className="companion-profile-roster-col">
            <div className="companion-profile-section-label">Choose companion</div>
            <div className="companion-profile-list">
              {COMPANION_PRESETS.map((preset) => {
                const isSelected = selectedVariant === preset.id;
                const isActiveInApp = activeVariant === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`companion-profile-card ${isSelected ? "selected" : ""}`}
                    onClick={() => {
                      setSelectedVariant(preset.id);
                      setStoredCompanionVariant(preset.id);
                    }}
                  >
                    <span
                      className="companion-profile-avatar-tile"
                      style={{ backgroundColor: preset.accentHex }}
                    >
                      {preset.name.slice(0, 1)}
                    </span>
                    <div className="companion-profile-card-copy">
                      <strong>{preset.name}</strong>
                      <span>{preset.tagline}</span>
                    </div>
                    {isActiveInApp && (
                      <span className="companion-profile-active-mark" aria-label="Active">
                        <IconCheck size={13} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="companion-profile-footer">
          <span className="companion-profile-hint">
            Drag character to rotate or click to hop
          </span>
          <button
            type="button"
            className="studio-send-btn"
            onClick={() => {
              setStoredCompanionVariant(selectedVariant);
              onClose();
            }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};
