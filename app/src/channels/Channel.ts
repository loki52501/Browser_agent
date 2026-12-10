import type { ApprovalLevel, Channel, LinkChannel, UserId } from "../model/types";

/** Normalized inbound owner message received from any channel adapter. */
export interface ChannelMessageInput {
  channel: Channel;
  externalId?: string;
  text: string;
  callId?: string;
  receivedAt?: string;
}

/** An outbound channel delivery: whose it is, and optional metadata. */
export interface ChannelSendOptions {
  /** The user the message is for: a sender reaches that user's own chat or phone, no one else's. */
  userId: UserId;
  taskId?: string;
  conversationId?: string;
  kind?: string;
  metadata?: Record<string, unknown>;
}

/** Payload for delivering an approval prompt through a channel. */
export interface ChannelApprovalPrompt {
  userId: UserId;
  approvalId: string;
  taskId: string;
  level: ApprovalLevel;
  summary: string;
  approvalUrl?: string;
  /** On a phone task: where the link also went (the call says so, never the link). */
  linksSentTo?: LinkChannel;
}

/** Payload for delivering a human handoff portal link through a channel. */
export interface ChannelHandoffPrompt {
  userId: UserId;
  handoffId: string;
  taskId: string;
  reason: string;
  portalUrl: string;
  /** On a phone task: where the link also went (the call says so, never the link). */
  linksSentTo?: LinkChannel;
}

/** Payload for placing an outbound callback phone call. */
export interface OutboundCallRequest {
  userId: UserId;
  text: string;
  /** On a call-back that brings an answer: the request and the answer, heard in full first. */
  callback?: { goal: string; answer: string };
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
  sendText(text: string, opts: ChannelSendOptions): Promise<void>;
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
