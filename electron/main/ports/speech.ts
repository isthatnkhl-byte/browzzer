import type { ProviderUsageEvent } from "./models";

export class SpeechProviderError extends Error {
  readonly statusCode = 400;
}

export interface SpeechVoice {
  id: string;
  name: string;
  language?: string;
}

export interface SpeechSynthesisOptions {
  voice?: string;
}

export interface GeneratedAudio {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
}

export interface SpeechPort {
  id?: string;
  configured?: boolean;
  transcriptionConfigured?: boolean;
  voices?: readonly SpeechVoice[];
  defaultVoice?: string;
  refreshVoices?(signal?: AbortSignal, force?: boolean): Promise<void>;
  synthesize(
    text: string,
    voiceOrOptions?: string | SpeechSynthesisOptions,
    signal?: AbortSignal,
    report?: (usage: ProviderUsageEvent) => void,
  ): Promise<{ bytes: Buffer; mimeType: string; fileName?: string }>;
  transcribe(
    audio: Buffer | { bytes: Uint8Array; mimeType: string; name: string },
    mimeType?: string,
    signal?: AbortSignal,
    report?: (usage: ProviderUsageEvent) => void,
  ): Promise<string>;
  close?(): Promise<void> | void;
}

export interface LocalSpeechControls {
  prepare(signal?: AbortSignal): Promise<void>;
  prepareTranscription(signal?: AbortSignal): Promise<void>;
  status(): { state: "not_downloaded" | "downloading" | "ready" | "failed"; progress?: number };
  transcriptionStatus(): {
    state: "not_downloaded" | "downloading" | "ready" | "failed";
    progress?: number;
  };
  close(): Promise<void>;
}
