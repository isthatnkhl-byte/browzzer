export interface ScheduleSummary {
  id: string;
  name: string;
  cronExpression?: string;
  onceAt?: string;
  timeZone: string;
  enabled: boolean;
  nextRunAt?: string | null;
}

export interface SchedulePort {
  initialize(): Promise<void>;
  list(): Promise<ScheduleSummary[]>;
  pause(scheduleId: string, paused: boolean): Promise<void>;
  close(): Promise<void>;
}

export interface KeepAwakePort {
  set(working: boolean): void;
  acquire(reason: string): () => void;
}
