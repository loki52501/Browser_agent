import type express from "express";
import type { ChannelTap, InviteAsk, InviteSent } from "../../model/types";
import type { Runner } from "../../runner/Runner";
import type { PhoneContext } from "../phoneContext";
import type { OutboundCallResult } from "../Channel";

/** Which voice stack answers the phone (VOICE_PROVIDER). */
export const VOICE_PROVIDERS = ["vapi", "vapi_live", "openai_live"] as const;
export type VoiceProviderName = (typeof VOICE_PROVIDERS)[number];

/** Seconds a call spent talking and in standby, and what they cost, as the provider reported them. */
export interface CallUsage {
  provider: VoiceProviderName;
  activeSeconds: number;
  standbySeconds: number;
  costUsd: number | null;
}

/**
 * A call's lifecycle, from any provider. `vapiCallId` is the provider's call id (the calls row's
 * `vapi_call_id`, whatever the provider); `controlUrl` is how that provider reaches the live call.
 */
export type VoiceCallEvent =
  | { type: "status-update"; vapiCallId: string; status: string; controlUrl?: string }
  | { type: "end-of-call-report"; vapiCallId: string; endedReason?: string; transcript?: string; usage?: CallUsage };

/** The call a webhook is about. `number` is the other end: the caller, or whom we called. */
export interface VoiceCallRef {
  id?: string;
  number?: string;
  controlUrl?: string;
}

/**
 * Who a call acts for. A verified number reaches its user's harness: their runner, their memory,
 * their call-backs. Anything else is refused, and `hangUpWith` is spoken before the call ends.
 */
export type VoiceCaller =
  | {
      kind: "user";
      runner: Runner;
      /** The caller's details and recent requests for get_context / remember; without it they say so. */
      context?: PhoneContext;
      onCallEvent?: (event: VoiceCallEvent) => Promise<void> | void;
      /** invite_user for this caller: the link goes to their own Telegram or email, never into the call. */
      invite?: (ask: InviteAsk) => Promise<InviteSent>;
    }
  | { kind: "refused"; reply: string; hangUpWith?: string };

/** What every provider's inbound webhook needs from the app. */
export interface VoiceInboundDeps {
  /** Resolves each call to the user it acts for. */
  callerOf: (call: VoiceCallRef) => Promise<VoiceCaller>;
  /** Times each webhook and tool call as a CATScan `channel.edge`. */
  tap?: ChannelTap;
}

/** The answer a call-back brings: the person hears it in full before anything else. */
export interface CallbackContext {
  goal: string;
  answer: string;
}

/** An outbound call: whom to call, what to say, and on a call-back the request and its answer. */
export interface VoicePlaceCall {
  number: string;
  text: string;
  callback?: CallbackContext;
}

/**
 * A phone voice stack. Inbound calls, tool calls and transcripts reach the app through `inbound`;
 * the app speaks into a live call, ends it, or places a call through the rest. `liveRef` is the
 * calls row's control URL: whatever this provider needs to reach that live call.
 */
export interface VoiceProvider {
  readonly name: VoiceProviderName;
  /** Webhook routes for this provider, or undefined when its webhook secret is unset. */
  inbound(deps: VoiceInboundDeps): express.Router | undefined;
  /** Gives the voice model a system message on a live call; it says it in its own words. */
  speak(liveRef: string, content: string): Promise<void>;
  /** Says `sayFirst` word for word, if given, then hangs up. */
  endCall(liveRef: string, sayFirst?: string): Promise<void>;
  /** True when this provider can place outbound calls. */
  canCall(): boolean;
  placeOutboundCall(req: VoicePlaceCall): Promise<OutboundCallResult>;
}
