import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentSkillCategory, AgentSkillItem } from "../../shared/agentSkills";
import { IconClose, IconPlus, IconTerminal } from "./Icons";

export const SkillsManagerModal: React.FC<{
  open: boolean;
  skills: AgentSkillItem[];
  onClose: () => void;
  onUseSkill: (skill: AgentSkillItem) => void;
  onRefresh: () => Promise<void>;
}> = ({ open, skills, onClose, onUseSkill, onRefresh }) => {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [description, setDescription] = useState("");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [category, setCategory] = useState<AgentSkillCategory>("automation");
  const [domain, setDomain] = useState("*");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("browzzer:modal-overlay", { detail: { open: true } }));
    return () => {
      window.dispatchEvent(new CustomEvent("browzzer:modal-overlay", { detail: { open: false } }));
    };
  }, [open]);

  if (!open) return null;

  const customSkills = skills.filter((s) => !s.builtin);
  const builtinSkills = skills.filter((s) => s.builtin);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const api = window.browzzerAPI;
    if (!api) return;
    setSaving(true);
    try {
      await api.invoke("skills:save", {
        name,
        command: command || undefined,
        description,
        promptTemplate,
        category,
        domain: domain || "*",
      });
      setName("");
      setCommand("");
      setDescription("");
      setPromptTemplate("");
      setDomain("*");
      setCreating(false);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save skill.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (idOrSlug: string) => {
    const api = window.browzzerAPI;
    if (!api) return;
    try {
      await api.invoke("skills:delete", { idOrSlug });
      await onRefresh();
    } catch {
      // Ignore deletion errors in preview mode
    }
  };

  const modalNode = (
    <div
      className="skills-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Agent Skills and Slash Commands"
      onClick={onClose}
    >
      <div className="skills-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="skills-modal-head">
          <div className="skills-modal-title-wrap">
            <IconTerminal size={16} />
            <div>
              <strong>Agent Skills &amp; / Commands</strong>
              <span>Run built-in skills, learned page scripts, or add custom /shortcuts</span>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="pill-btn primary"
              onClick={() => setCreating((v) => !v)}
            >
              <IconPlus size={12} />
              <span>{creating ? "Cancel" : "New Skill"}</span>
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              <IconClose size={14} />
            </button>
          </div>
        </div>

        <div className="skills-modal-body">
          {creating && (
            <form className="skills-create-form" onSubmit={(e) => void handleSave(e)}>
              <div className="skills-form-grid">
                <input
                  className="field-input"
                  placeholder="Skill title (e.g. Daily Brief)"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
                <input
                  className="field-input"
                  placeholder="Command (e.g. daily-brief)"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
                <select
                  className="field-select"
                  value={category}
                  onChange={(e) => setCategory(e.target.value as AgentSkillCategory)}
                >
                  <option value="automation">Automation</option>
                  <option value="research">Research</option>
                  <option value="reading">Reading</option>
                  <option value="scripts">Scripts</option>
                </select>
                <input
                  className="field-input"
                  placeholder="Domain scope (* for all)"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                />
              </div>
              <input
                className="field-input"
                placeholder="Short description shown in / popup"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
              <textarea
                className="skills-textarea"
                placeholder="Agent instructions executed whenever /command runs..."
                value={promptTemplate}
                onChange={(e) => setPromptTemplate(e.target.value)}
                required
              />
              {error && <div className="skills-form-error">{error}</div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="submit" className="pill-btn primary" disabled={saving}>
                  {saving ? "Saving..." : "Save Skill"}
                </button>
              </div>
            </form>
          )}

          {customSkills.length > 0 && (
            <div className="skills-section">
              <div className="skills-section-label">Custom Skills &amp; Learned Scripts</div>
              <div className="skills-grid">
                {customSkills.map((sk) => (
                  <div key={sk.id} className="skill-card">
                    <div className="skill-card-head">
                      <span className="slash-cmd-badge">/{sk.command}</span>
                      <span className="skill-card-tag">
                        {sk.kind === "script" ? "Script" : "Custom"}
                      </span>
                    </div>
                    <strong className="skill-card-name">{sk.name}</strong>
                    <p className="skill-card-desc">{sk.description}</p>
                    <div className="skill-card-actions">
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => {
                          onUseSkill(sk);
                          onClose();
                        }}
                      >
                        Insert /{sk.command}
                      </button>
                      <button
                        type="button"
                        className="pill-btn danger-ghost"
                        onClick={() => void handleDelete(sk.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="skills-section">
            <div className="skills-section-label">Built-in Skills &amp; Session Commands</div>
            <div className="skills-grid">
              {builtinSkills.map((sk) => (
                <div key={sk.id} className="skill-card">
                  <div className="skill-card-head">
                    <span className="slash-cmd-badge">/{sk.command}</span>
                    <span className="skill-card-tag">{sk.category}</span>
                  </div>
                  <strong className="skill-card-name">{sk.name}</strong>
                  <p className="skill-card-desc">{sk.description}</p>
                  <div className="skill-card-actions">
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => {
                        onUseSkill(sk);
                        onClose();
                      }}
                    >
                      Use /{sk.command}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};
