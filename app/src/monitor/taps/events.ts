/**
 * The channels' tap: main.ts hands this to Telegram and the phone webhook, which time each
 * inbound event with it. The edge span holds the runner's `channel.in` (and so joins the task's
 * trace once routing names the task); channels say only types, ids and outcomes, never text.
 */
import type { ChannelTap } from "../../model/types";
import type { Telemetry } from "../Telemetry";

export function channelTap(telemetry: Telemetry): ChannelTap {
  return (edge, fn) =>
    telemetry.span(
      { kind: "channel.edge", name: `${edge.channel} ${edge.type}`, agent: "system", attrs: { channel: edge.channel, type: edge.type } },
      (span) => fn({ set: (attrs) => span.set(attrs) }),
    );
}
