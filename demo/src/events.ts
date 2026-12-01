import type { TaskEvent } from "./types";

export class EventBus {
  private readonly events: TaskEvent[] = [];
  private readonly listeners = new Set<(e: TaskEvent) => void>();

  emit(e: TaskEvent): void {
    this.events.push(e);
    for (const listener of [...this.listeners]) {
      listener(e);
    }
  }

  on(listener: (e: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  history(): TaskEvent[] {
    return [...this.events];
  }
}
