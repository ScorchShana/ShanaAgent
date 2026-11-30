import { WebRequestUnknownError } from "./connection.js";

export interface HistorySyncContext {
  connectionEpoch: number;
  sessionGeneration: number;
}

export interface HistoryPageResult {
  current?: boolean;
  hasMore?: boolean;
  nextFromRecordSeq?: number;
}

interface HistorySyncOptions {
  context(): HistorySyncContext | null;
  lastRecordSeq(): number;
  load(fromRecordSeq: number, context: HistorySyncContext): Promise<HistoryPageResult>;
  resync(): void;
  notify(message: string): void;
}

interface ActiveSync extends HistorySyncContext {
  token: number;
}

const RETRY_DELAYS = [500, 1000, 2000, 5000, 5000];

export class HistorySync {
  private dirty = true;
  private active: ActiveSync | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private waitingForResync = false;
  private failures = 0;
  private notified = false;
  private token = 0;

  constructor(private readonly options: HistorySyncOptions) {}

  get state(): { dirty: boolean; loading: boolean; retrying: boolean; failures: number } {
    return {
      dirty: this.dirty,
      loading: this.active !== null,
      retrying: this.retryTimer !== null,
      failures: this.failures,
    };
  }

  markDirty(): void {
    this.dirty = true;
    this.start();
  }

  reset(): void {
    this.token++;
    this.active = null;
    this.clearRetry();
    this.waitingForResync = false;
    this.failures = 0;
    this.notified = false;
    this.dirty = true;
  }

  resume(): void {
    this.waitingForResync = false;
    this.start();
  }

  pause(): void {
    this.waitingForResync = true;
    this.dirty = true;
    this.clearRetry();
  }

  retryNow(): void {
    this.clearRetry();
    this.failures = 0;
    this.notified = false;
    this.dirty = true;
    this.start();
  }

  private start(): void {
    if (this.active || this.retryTimer || this.waitingForResync || !this.dirty || !this.options.context())
      return;
    const context = this.options.context();
    if (!context) return;
    const active = { ...context, token: ++this.token };
    this.active = active;
    void this.drain(active);
  }

  private async drain(active: ActiveSync): Promise<void> {
    try {
      while (this.dirty && this.isCurrent(active) && this.options.context()) {
        this.dirty = false;
        const fromRecordSeq = this.options.lastRecordSeq() + 1;
        try {
          const page = await this.options.load(fromRecordSeq, {
            connectionEpoch: active.connectionEpoch,
            sessionGeneration: active.sessionGeneration,
          });
          if (!this.isCurrent(active)) return;
          if (page.current !== true) {
            this.dirty = true;
            this.waitingForResync = true;
            this.options.resync();
            return;
          }
          if (page.hasMore && (page.nextFromRecordSeq ?? 0) <= fromRecordSeq)
            throw new Error("历史同步未前进");
          if (page.hasMore) this.dirty = true;
          this.failures = 0;
          this.notified = false;
        } catch (error) {
          if (!this.isCurrent(active) || !this.options.context()) return;
          this.dirty = true;
          this.failures++;
          if (!this.notified) {
            this.notified = true;
            this.options.notify(error instanceof Error ? error.message : "读取历史失败");
          }
          if (error instanceof WebRequestUnknownError) {
            this.waitingForResync = true;
            this.options.resync();
          } else this.scheduleRetry(active);
          return;
        }
      }
    } finally {
      if (this.active === active) this.active = null;
      if (this.isCurrent(active) && this.dirty && !this.retryTimer && !this.waitingForResync) this.start();
    }
  }

  private scheduleRetry(active: ActiveSync): void {
    const delay = RETRY_DELAYS[Math.min(this.failures - 1, RETRY_DELAYS.length - 1)]!;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.isCurrent(active)) this.start();
    }, delay);
  }

  private isCurrent(active: ActiveSync): boolean {
    const context = this.options.context();
    return (
      active.token === this.token &&
      context?.connectionEpoch === active.connectionEpoch &&
      context.sessionGeneration === active.sessionGeneration
    );
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
