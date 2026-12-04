import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppStore } from "../electron/main/storage/appStore";
import {
  isEditableInputElement,
  isTypingKeyForSound,
} from "../src/audio/mechanicalSound";

describe("Mechanical Keyboard Sounds & Focus Mode Settings", () => {
  it("enables mechanicalKeySounds by default and persists toggle in AppStore", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-keysound-"));
    try {
      const store = new AppStore(tmpDir);
      expect(store.getSettings().mechanicalKeySounds).toBe(true);

      const updated = store.updateSettings({ mechanicalKeySounds: false });
      expect(updated.mechanicalKeySounds).toBe(false);
      store.flushSync();

      const reloaded = new AppStore(tmpDir);
      expect(reloaded.getSettings().mechanicalKeySounds).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("filters typing keys cleanly for mechanical click-clack playback", () => {
    expect(isTypingKeyForSound("a")).toBe(true);
    expect(isTypingKeyForSound(" ")).toBe(true);
    expect(isTypingKeyForSound("Enter")).toBe(true);
    expect(isTypingKeyForSound("Backspace")).toBe(true);

    expect(isTypingKeyForSound("")).toBe(false);
    expect(isTypingKeyForSound(undefined)).toBe(false);
    expect(isTypingKeyForSound("Shift")).toBe(false);
    expect(isTypingKeyForSound("Control")).toBe(false);
    expect(isTypingKeyForSound("Alt")).toBe(false);
    expect(isTypingKeyForSound("Escape")).toBe(false);
    expect(isTypingKeyForSound("F11")).toBe(false);
  });

  it("identifies editable inputs, textareas, and contenteditable targets", () => {
    expect(isEditableInputElement(null)).toBe(false);
    expect(
      isEditableInputElement({
        tagName: "INPUT",
        type: "text",
        readOnly: false,
        disabled: false,
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableInputElement({
        tagName: "INPUT",
        type: "checkbox",
        readOnly: false,
        disabled: false,
      } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isEditableInputElement({
        tagName: "INPUT",
        type: "text",
        readOnly: true,
        disabled: false,
      } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isEditableInputElement({
        tagName: "TEXTAREA",
        readOnly: false,
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableInputElement({
        tagName: "DIV",
        isContentEditable: true,
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableInputElement({
        tagName: "DIV",
        isContentEditable: false,
      } as unknown as EventTarget),
    ).toBe(false);
  });
});
