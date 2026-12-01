import { randomUUID } from "node:crypto";
import type { Decision } from "./types";

interface PendingApproval {
  approvalId: string;
  taskId: string;
  summary: string;
  resolve: (decision: Decision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Approvals {
  private current: PendingApproval | null = null;

  constructor(private readonly timeoutMs: number) {}

  request(taskId: string, summary: string): { approvalId: string; decision: Promise<Decision> } {
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current = null;
    }

    const approvalId = randomUUID();
    let resolveDecision!: (decision: Decision) => void;
    const decision = new Promise<Decision>((resolve) => {
      resolveDecision = resolve;
    });

    const timer = setTimeout(() => {
      if (this.current?.approvalId === approvalId) {
        const resolve = this.current.resolve;
        this.current = null;
        resolve("timeout");
      }
    }, this.timeoutMs);

    this.current = { approvalId, taskId, summary, resolve: resolveDecision, timer };
    return { approvalId, decision };
  }

  resolve(approvalId: string, decision: "approve" | "cancel"): boolean {
    if (!this.current || this.current.approvalId !== approvalId) {
      return false;
    }
    const { timer, resolve } = this.current;
    clearTimeout(timer);
    this.current = null;
    resolve(decision);
    return true;
  }

  pending(): { approvalId: string; taskId: string; summary: string } | null {
    if (!this.current) return null;
    const { approvalId, taskId, summary } = this.current;
    return { approvalId, taskId, summary };
  }
}
