import { expect, it } from "@effect/vitest";

import * as Channels from "../ipc/channels.ts";
import { isPresenceOverlaySender, registerPresenceOverlay } from "./trustedOverlay.ts";

it("allows bootstrap reads only from the registered overlay document's main frame", () => {
  const frame = {};
  let url = "t3://app/overlay/orb";
  const unregister = registerPresenceOverlay(30, {
    frame: () => frame,
    url: () => url,
    expectedUrl: url,
  });
  const event = { sender: { id: 30 }, senderFrame: frame };
  try {
    expect(isPresenceOverlaySender(event, Channels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL)).toBe(
      true,
    );
    expect(isPresenceOverlaySender(event, Channels.PRESENCE_ACTION_CHANNEL)).toBe(true);
    expect(isPresenceOverlaySender(event, Channels.PRESENCE_GLOW_INTERACTIVE_CHANNEL)).toBe(true);
    expect(isPresenceOverlaySender(event, Channels.PRESENCE_SET_STATE_CHANNEL)).toBe(false);
    expect(isPresenceOverlaySender(event, Channels.SET_CLIENT_SETTINGS_CHANNEL)).toBe(false);
    expect(isPresenceOverlaySender(event, Channels.OPEN_EXTERNAL_CHANNEL)).toBe(false);
    expect(
      isPresenceOverlaySender({ ...event, senderFrame: {} }, Channels.PRESENCE_ACTION_CHANNEL),
    ).toBe(false);
    expect(
      isPresenceOverlaySender({ ...event, sender: { id: 31 } }, Channels.PRESENCE_ACTION_CHANNEL),
    ).toBe(false);
    url = "https://example.com/";
    expect(isPresenceOverlaySender(event, Channels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL)).toBe(
      false,
    );
  } finally {
    unregister();
  }
  expect(isPresenceOverlaySender(event, Channels.PRESENCE_ACTION_CHANNEL)).toBe(false);
});
