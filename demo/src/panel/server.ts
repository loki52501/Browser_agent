import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Response } from "express";
import type { Engine } from "../engine/Engine";
import type { EventBus } from "../events";
import type { Handoffs } from "../handoff";
import { createPortalRouter } from "../portal/router";
import type { Channel, Step, TaskEvent, TaskMode, TaskStatus } from "../types";

export interface PanelState {
  current: {
    goal: string;
    mode: TaskMode;
    channel: Channel;
    steps: { text: string; ok: boolean; ms: number }[];
    aiCalls: number;
    waitingFor: string | null;
    handoff?: { reason: string; url: string; portalUrl: string } | null;
    startedAt: number;
    finished: null | { status: TaskStatus; summary: string; ms: number };
  } | null;
  lastAiRun: { ms: number; aiCalls: number } | null;
  lastReplay: { ms: number; aiCalls: number } | null;
}

function formatStep(step: Step): string {
  switch (step.action) {
    case "click":
      return `Click "${step.name}"`;
    case "fill":
      return `Fill "${step.name}" with "${step.value}"`;
    case "select":
      return `Select "${step.value}" in "${step.name}"`;
    case "navigate":
      return `Open ${step.url}`;
    case "press":
      return `Press "${step.key}"`;
    case "scroll":
      return `Scroll ${step.direction}`;
    case "back":
      return "Go back";
    case "wait":
      return `Wait ${step.ms} ms`;
  }
}

export function summarise(events: TaskEvent[]): PanelState {
  let current: PanelState["current"] = null;
  let currentTaskId: string | null = null;
  let lastAiRun: PanelState["lastAiRun"] = null;
  let lastReplay: PanelState["lastReplay"] = null;

  for (const event of events) {
    switch (event.type) {
      case "task-started":
        currentTaskId = event.taskId;
        current = {
          goal: event.goal,
          mode: event.mode,
          channel: event.channel,
          steps: [],
          aiCalls: 0,
          waitingFor: null,
          handoff: null,
          startedAt: event.at,
          finished: null,
        };
        break;
      case "ai-call":
        if (current && currentTaskId === event.taskId) {
          current.aiCalls = event.count;
        }
        break;
      case "step":
        if (current && currentTaskId === event.taskId) {
          current.steps.push({
            text: formatStep(event.step),
            ok: event.ok,
            ms: event.ms,
          });
        }
        break;
      case "approval-requested":
        if (current && currentTaskId === event.taskId) {
          current.waitingFor = event.summary;
        }
        break;
      case "approval-resolved":
        if (current && currentTaskId === event.taskId) {
          current.waitingFor = null;
        }
        break;
      case "handoff-requested":
        if (current && currentTaskId === event.taskId) {
          current.handoff = {
            reason: event.reason,
            url: event.url,
            portalUrl: event.portalUrl,
          };
        }
        break;
      case "handoff-resolved":
        if (current && currentTaskId === event.taskId) {
          current.handoff = null;
        }
        break;
      case "task-finished":
        if (current && currentTaskId === event.taskId) {
          current.aiCalls = event.aiCalls;
          current.waitingFor = null;
          current.handoff = null;
          current.finished = {
            status: event.status,
            summary: event.summary,
            ms: event.ms,
          };
        }
        if (event.status === "done") {
          if (event.mode === "ai") {
            lastAiRun = { ms: event.ms, aiCalls: event.aiCalls };
          } else if (event.mode === "replay") {
            lastReplay = { ms: event.ms, aiCalls: event.aiCalls };
          }
        }
        break;
    }
  }

  return { current, lastAiRun, lastReplay };
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.join(currentDir, "public", "index.html");

export function startPanel(
  port: number,
  bus: EventBus,
  portalDeps?: { handoffs: Handoffs; engine: Engine },
): Promise<{ url: string; close(): Promise<void> }> {
  const app = express();
  const activeClients = new Set<{ res: Response; unsubscribe: () => void }>();

  if (portalDeps) {
    app.use("/portal", createPortalRouter(portalDeps));
  }

  app.get("/", (_req, res) => {
    res.sendFile(indexHtmlPath);
  });

  app.get("/state", (_req, res) => {
    res.json(summarise(bus.history()));
  });

  app.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    const unsubscribe = bus.on((event) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    });

    const client = { res, unsubscribe };
    activeClients.add(client);

    req.on("close", () => {
      unsubscribe();
      activeClients.delete(client);
      if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${address.port}`;
      resolve({
        url,
        close: () =>
          new Promise<void>((res, rej) => {
            for (const client of activeClients) {
              client.unsubscribe();
              if (!client.res.writableEnded) {
                client.res.end();
              }
            }
            activeClients.clear();
            server.close((err) => (err ? rej(err) : res()));
            server.closeAllConnections?.();
          }),
      });
    });
    server.on("error", reject);
  });
}
