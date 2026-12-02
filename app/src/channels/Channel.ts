import type { ApprovalLevel, Channel } from "../model/types";

/** Normalized inbound owner message received from any channel adapter. */
export interface ChannelMessageInput {
  channel: Channel;
  externalId?: string;
  text: string;
  callId?: string;
  receivedAt?: string;
}

/** Optional metadata attached to an outbound channel delivery. */
export interface ChannelSendOptions {
  taskId?: string;
  conversationId?: string;
  kind?: string;
  metadata?: Record<string, unknown>;
}

/** Payload for delivering an approval prompt through a channel. */
export interface ChannelApprovalPrompt {
  approvalId: string;
  taskId: string;
  level: ApprovalLevel;
  summary: string;
  approvalUrl?: string;
}

/** Payload for delivering a human handoff portal link through a channel. */
export interface ChannelHandoffPrompt {
  handoffId: string;
  taskId: string;
  reason: string;
  portalUrl: string;
}

/** Payload for placing an outbound callback phone call. */
export interface OutboundCallRequest {
  text: string;
  taskId?: string;
  conversationId?: string;
}

/** Result of attempting to place an outbound phone call. */
export interface OutboundCallResult {
  placed: boolean;
  vapiCallId?: string;
  error?: string;
}

/** Outbound channel transport used by the outbox dispatcher. */
export interface ChannelSender {
  readonly channel: Channel;
  isConfigured(): boolean;
  sendText(text: string, opts?: ChannelSendOptions): Promise<void>;
  sendApprovalRequest?(prompt: ChannelApprovalPrompt): Promise<void>;
  sendHandoffRequest?(prompt: ChannelHandoffPrompt): Promise<void>;
  placeOutboundCall?(req: OutboundCallRequest): Promise<OutboundCallResult>;
}

/** Background worker that claims pending outbox rows and delivers them reliably. */
export interface OutboxDispatcher {
  registerSender(sender: ChannelSender): void;
  start(): void;
  stop(): Promise<void>;
  dispatchOnce(): Promise<number>;
}
