import type { AdblockStats, ExtensionInfo, VpnWorkspaceStatus } from "../../../shared/types";

export type StudioDocKind =
  | "pdf"
  | "pptx"
  | "docx"
  | "markdown"
  | "csv"
  | "json"
  | "text";

export interface StudioAnnotationMark {
  id: string;
  page: number;
  tool: "highlight" | "pen" | "underline" | "rect" | "note";
  color: string;
  strokeWidth: number;
  points?: Array<{ x: number; y: number }>;
  rect?: { x: number; y: number; w: number; h: number };
  text?: string;
  createdAt: number;
}

export interface StudioDocumentState {
  source: string;
  fileName: string;
  kind: StudioDocKind;
  lastOpenedAt: number;
  bookmarkedPages: number[];
  notes: string;
  marks: StudioAnnotationMark[];
}

export interface DocumentStudioPort {
  getState(source: string): StudioDocumentState | null;
  saveState(state: StudioDocumentState): StudioDocumentState;
  listRecent(limit?: number): StudioDocumentState[];
}

export interface VpnTunnelPort {
  getWorkspaceStatus(workspaceId: string): VpnWorkspaceStatus;
  shutdownAll?(): Promise<void>;
}

export interface AdblockPort {
  isEnabled(): boolean;
  getStats(): AdblockStats;
}

export interface ExtensionHostPort {
  listExtensions(workspaceId?: string): ExtensionInfo[];
}
