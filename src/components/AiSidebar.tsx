import React, { useState } from "react";
import {
  CLI_AGENT_BOT_PRESETS,
  getCliAgentBotMeta,
  isCliAgentProviderId,
  type BrowserSettings,
  type ChatLoopState,
  type TabSnapshot,
  type UserRequestAnswer,
  type UserRequestView,
} from "../../shared/types";
import { IconBot, IconClose, IconSettings } from "./Icons";

interface AiSidebarProps {
  chat: ChatLoopState;
  requests: UserRequestView[];
  activeTab: TabSnapshot | null;
  settings: BrowserSettings;
  onSend: (prompt: string) => void;
  onSteer: (instruction: string) => void;
  onStop: () => void;
  onClear: () => void;
  onAnswerRequest: (requestId: string, answer: UserRequestAnswer) => void;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onCloseSidebar: () => void;
}

export const AiSidebar: React.FC<AiSidebarProps> = React.memo(({
  chat,
  requests,
  activeTab,
  settings,
  onSend,
  onSteer,
  onStop,
  onClear,
  onAnswerRequest,
  onUpdateSettings,
  onCloseSidebar,
}) => {
  const [input, setInput] = useState("");
  const [showConfig, setShowConfig] = useState(false);

  const isRunning = chat.status === "running" || chat.status === "waiting_user";

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const val = input.trim();
    if (!val) return;
    setInput("");
    if (isRunning) {
      onSteer(val);
    } else {
      onSend(val);
    }
  };

  return (
    <aside className="ai-sidebar">
      <div className="ai-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <IconBot size={16} />
          <strong style={{ fontSize: 13 }}>Browzzer AI</strong>
          <span className="tab-badge">
            {chat.status === "idle" ? "Ready" : chat.status}
          </span>
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          <button
            className={`icon-btn ${showConfig ? "active" : ""}`}
            title="AI Provider Settings"
            onClick={() => setShowConfig((v) => !v)}
          >
            <IconSettings size={14} />
          </button>
          <button className="pill-btn" onClick={onClear}>
            New
          </button>
          <button className="icon-btn" title="Hide AI Sidebar" onClick={onCloseSidebar}>
            <IconClose size={14} />
          </button>
        </div>
      </div>

      {showConfig && (
        <div className="ai-config-panel">
          <div className="row-between">
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>Provider</span>
            <select
              className="field-select"
              style={{ width: 190 }}
              value={settings.ai.provider}
              onChange={(e) => {
                const nextProvider = e.target.value as BrowserSettings["ai"]["provider"];
                const cliMeta = getCliAgentBotMeta(nextProvider);
                onUpdateSettings({
                  ai: {
                    ...settings.ai,
                    provider: nextProvider,
                    ...(cliMeta ? { model: cliMeta.defaultModel } : {}),
                  },
                });
              }}
            >
              <optgroup label="Local CLI Agent Bots">
                {CLI_AGENT_BOT_PRESETS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.shortLabel}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
          <input
            className="field-input"
            placeholder="Model name"
            value={settings.ai.model}
            onChange={(e) =>
              onUpdateSettings({ ai: { ...settings.ai, model: e.target.value } })
            }
          />
          {isCliAgentProviderId(settings.ai.provider) && (
            <input
              className="field-input"
              placeholder={`CLI path (${getCliAgentBotMeta(settings.ai.provider)?.defaultExecutable || "binary"})`}
              value={settings.ai.cliExecutablePath || settings.ai.claudeExecutablePath || ""}
              onChange={(e) =>
                onUpdateSettings({
                  ai: {
                    ...settings.ai,
                    cliExecutablePath: e.target.value,
                    ...(settings.ai.provider === "claude-acp"
                      ? { claudeExecutablePath: e.target.value }
                      : {}),
                  },
                })
              }
            />
          )}
          {settings.ai.provider !== "ollama" &&
            settings.ai.provider !== "compatible" &&
            !isCliAgentProviderId(settings.ai.provider) && (
            <input
              type="password"
              className="field-input"
              placeholder="API Key"
              value={settings.ai.apiKey}
              onChange={(e) =>
                onUpdateSettings({ ai: { ...settings.ai, apiKey: e.target.value } })
              }
            />
          )}
        </div>
      )}

      <div className="ai-thread">
        {chat.messages.length === 0 && (
          <div className="card" style={{ gap: 6 }}>
            <strong>Agentic Browsing Ready</strong>
            <span style={{ color: "var(--text-secondary)", fontSize: 12, lineHeight: 1.45 }}>
              Commands run through Browzzer&apos;s AgentDOM architecture: element IDs (`bwz-id`), human-paced input, automatic sensitive sign-in/payment takeover isolation, and adaptive rate limiting.
            </span>
          </div>
        )}

        {chat.messages.map((m) => (
          <div key={m.id} className={`msg-bubble ${m.role}`}>
            {m.thinkingText && (
              <details style={{ marginBottom: 6, fontSize: 11, color: "var(--text-secondary)" }}>
                <summary style={{ cursor: "pointer" }}>Reasoning</summary>
                <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{m.thinkingText}</div>
              </details>
            )}
            {m.text && <div>{m.text}</div>}
            {m.streaming && !m.text && (
              <div style={{ fontSize: 11, color: "var(--text-secondary)" }}>Streaming response...</div>
            )}
            {m.modelUsed && (
              <div style={{ fontSize: 10, color: "var(--text-secondary)", marginTop: 4 }}>
                {m.modelUsed}
              </div>
            )}
            {m.toolCalls?.map((tc) => (
              <div key={tc.id} className="tool-chip">
                <div className="tool-chip-head">
                  <span>{tc.name}</span>
                  <span style={{ color: tc.status === "error" ? "var(--danger)" : "var(--accent)" }}>
                    {tc.status}
                  </span>
                </div>
                {tc.output && <div className="tool-chip-out">{tc.output}</div>}
              </div>
            ))}
            {m.screenshotPreview && (
              <img
                src={m.screenshotPreview}
                alt="Tab observation"
                style={{
                  marginTop: 8,
                  width: "100%",
                  borderRadius: 6,
                  border: "1px solid var(--border-subtle)",
                }}
              />
            )}
          </div>
        ))}
      </div>

      {/* Pending UserRequests Cards */}
      {requests.map((req) => (
        <div key={req.id} className="request-card">
          <div className="row-between">
            <strong style={{ fontSize: 12, textTransform: "uppercase" }}>
              {req.purpose === "sign-in"
                ? "Private Sign-In Takeover"
                : req.purpose === "payment"
                  ? "Protected Payment Takeover"
                  : req.purpose === "captcha"
                    ? "CAPTCHA Verification"
                    : req.purpose === "question"
                      ? "Agent Question"
                      : "User Takeover"}
            </strong>
            {req.stage.kind === "user" && req.stage.returnBlocked && (
              <span style={{ color: "var(--danger)", fontSize: 11 }}>Hand-back blocked</span>
            )}
          </div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{req.reason}</div>
          {req.purpose === "sign-in" && (
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Hygiene: Password &amp; OTP inputs plus frame history are wiped before returning to AI.
            </div>
          )}
          {req.purpose === "payment" && (
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Hygiene: Tab resets cleanly to a blank protected state before returning control.
            </div>
          )}

          {req.questions && req.questions[0] ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {req.questions[0].options.map((opt) => (
                <button
                  key={opt}
                  className="pill-btn primary"
                  onClick={() => onAnswerRequest(req.id, { action: "reply", reply: opt })}
                >
                  {opt}
                </button>
              ))}
              <button
                className="pill-btn"
                onClick={() => onAnswerRequest(req.id, { action: "skip" })}
              >
                Skip
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                className="pill-btn primary"
                onClick={() => onAnswerRequest(req.id, { action: "return" })}
              >
                Hand Back to AI
              </button>
              <button
                className="pill-btn"
                onClick={() => onAnswerRequest(req.id, { action: "failed" })}
              >
                Abort Request
              </button>
            </div>
          )}
        </div>
      ))}

      <form className="ai-composer" onSubmit={handleSubmit}>
        <div className="row-between" style={{ fontSize: 11, color: "var(--text-muted)" }}>
          <span>
            Target: {activeTab ? activeTab.title.slice(0, 26) : "None"}
          </span>
          <span>
            {settings.ai.provider} / {settings.ai.model}
          </span>
        </div>
        <textarea
          className="ai-textarea"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSubmit(e);
            }
          }}
          placeholder={
            isRunning
              ? "Send a live steering instruction…"
              : "Ask Browzzer AI to research, click, read tabs…"
          }
        />
        <div className="row-between">
          {isRunning ? (
            <button type="button" className="pill-btn warn" onClick={onStop}>
              Stop AI Loop
            </button>
          ) : (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Enter to send</span>
          )}
          <button type="submit" className="pill-btn primary">
            {isRunning ? "Steer" : "Run"}
          </button>
        </div>
      </form>
    </aside>
  );
});
