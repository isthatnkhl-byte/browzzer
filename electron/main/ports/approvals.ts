export type ApprovalStatus =
  | "pending"
  | "confirmed"
  | "executing"
  | "completed"
  | "expired"
  | "uncertain";

export interface ApprovalRecord {
  id: string;
  turnId: string;
  action: string;
  argsJson: string;
  status: ApprovalStatus;
  targetDigest?: string;
  verifiedBinding?: string;
  verifiedRevision?: string;
  createdAt: number;
  expiresAt?: number;
}

export interface ApprovalPort {
  propose(record: Omit<ApprovalRecord, "id" | "status" | "createdAt">): Promise<ApprovalRecord>;
  transition(id: string, from: ApprovalStatus, to: ApprovalStatus): Promise<boolean>;
  verifyTarget?(id: string, signal?: AbortSignal): Promise<{ valid: boolean; reason?: string }>;
  expireForTurn?(turnId: string): Promise<number>;
}
