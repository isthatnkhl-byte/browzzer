export interface TrashPort {
  ready(): Promise<boolean>;
  put(filePath: string, signal?: AbortSignal): Promise<void>;
}
