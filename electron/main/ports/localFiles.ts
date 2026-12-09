export type LocalFileAction =
  | "list"
  | "read"
  | "import"
  | "create_folder"
  | "move"
  | "trash"
  | "write"
  | "edit"
  | "export"
  | "keep_out";

export interface LocalFileEdit {
  oldText: string;
  newText: string;
}

export interface LocalFileResult {
  ok: boolean;
  path?: string;
  fileVersion?: string;
  content?: string;
  entries?: Array<{ name: string; kind: "file" | "folder"; size?: number }>;
  asks?: boolean;
  error?: string;
}

export interface LocalFilesPort {
  enabled(): boolean;
  execute(
    action: LocalFileAction,
    args: {
      path?: string;
      moves?: Array<{ from: string; to: string }>;
      paths?: string[];
      text?: string;
      overwrite?: boolean;
      expectedVersion?: string;
      edits?: LocalFileEdit[];
    },
    signal?: AbortSignal,
  ): Promise<LocalFileResult>;
}
