/**
 * Reads what the Agent has in hand (#1340): the snapshot, then the chats waiting for their result. One read runs at a
 * time: a tick that finds one in flight asks for a repeat right after it instead of starting a second, so a slow
 * network cannot make every answer arrive "too late" and be dropped.
 */
import type { AgentSnapshot, ChatWrapup } from '../../../../packages/agent-work/src/agent-api';

export interface WorkSource {
  snapshot(): Promise<AgentSnapshot>;
  chatWrapups(): Promise<ChatWrapup[]>;
}

export interface WorkSink {
  snapshot(next: AgentSnapshot): void;
  chats(next: ChatWrapup[]): void;
}

export class WorkReader {
  private running = false;
  private again: { fast: boolean } | undefined;
  /** bumped when what is watched changes: answers of older reads are dropped */
  private generation = 0;

  constructor(
    private readonly source: () => WorkSource | undefined,
    private readonly sink: WorkSink,
  ) {}

  /** drops the answers of reads in flight (the watched work changed) */
  reset(): void {
    this.generation += 1;
    this.again = undefined;
  }

  /**
   * `fast` is the call-in-hand round: only the snapshot, plus the chats when no voice work is in hand (a chat
   * wrap-up is not shown during a call). Other reads take both.
   */
  async read(fast = false): Promise<void> {
    if (this.running) {
      this.again = { fast: fast && (this.again?.fast ?? true) };
      return;
    }
    this.running = true;
    const generation = this.generation;
    try {
      const source = this.source();
      if (!source) return;
      const next = await source.snapshot();
      if (generation !== this.generation) return;
      // the snapshot is applied before the chats are asked for, so a slow chat list never holds it back
      this.sink.snapshot(next);
      if (next.features.webchat && !(fast && next.interaction)) {
        const chats = await source.chatWrapups().catch(() => undefined);
        if (chats && generation === this.generation) this.sink.chats(chats);
      } else if (!next.features.webchat && generation === this.generation) this.sink.chats([]);
    } catch {
      // the next round tries again; the screen keeps the last known state
    } finally {
      this.running = false;
      const repeat = this.again;
      this.again = undefined;
      if (repeat) void this.read(repeat.fast);
    }
  }
}
