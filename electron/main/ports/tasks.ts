export type TaskState = "open" | "done" | "cancelled";

export type TaskStatus =
  | "queued"
  | "working"
  | "needs_you"
  | "waiting"
  | "scheduled"
  | "failed"
  | "done"
  | "cancelled";

export interface TaskWakeCheck {
  kind: "url_change" | "file_exists";
  target: string;
  baseline?: string;
  etag?: string;
  lastModified?: string;
  selector?: string;
  intervalMinutes?: number;
  failures?: number;
}

export interface TaskRecord {
  id: string;
  turnId: string | null;
  sessionId: string;
  title: string;
  doneWhen: string;
  steps: string[];
  stepIndex: number;
  revision: number;
  appliedRevision: number;
  state: TaskState;
  status: TaskStatus;
  result?: string;
  nextCheck?: string;
  wakeCheck?: TaskWakeCheck | null;
}

export interface TaskTimelineEvent {
  id: string;
  turnId: string;
  type: string;
  summary: string;
  detail?: string | null;
  site?: string | null;
  createdAt: string;
}

export interface TaskPort {
  execute(input: { action: string; [key: string]: unknown }): Promise<Record<string, unknown>>;
  stop(taskId: string): Promise<void>;
  resumeDue?(threadId: string): Promise<boolean>;
  read?(threadId?: string): Promise<TaskRecord[]>;
  getTimeline?(taskId: string): TaskTimelineEvent[];
  drainQueuedTurns?(threadId?: string, limit?: number): Promise<number>;
  reconcileOnBoot?(): number;
}
