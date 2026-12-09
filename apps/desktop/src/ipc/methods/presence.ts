import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { desktopPresence } from "../../overlays/DesktopPresence.ts";
import * as Channels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const PresenceState = Schema.Struct({
  needsYou: Schema.Boolean,
  boardActive: Schema.Boolean,
  realScreenActive: Schema.Boolean,
  onboardingActive: Schema.Boolean,
  introActive: Schema.Boolean,
  voiceState: Schema.String,
  muted: Schema.Boolean,
});
export const setPresenceState = makeIpcMethod({
  channel: Channels.PRESENCE_SET_STATE_CHANNEL,
  payload: PresenceState,
  result: Schema.Void,
  handler: (state) => Effect.sync(() => desktopPresence()?.setState(state)),
});
export const getPresenceState = makeIpcMethod({
  channel: Channels.PRESENCE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: PresenceState,
  handler: () =>
    Effect.sync(
      () =>
        desktopPresence()?.getState() ?? {
          needsYou: false,
          boardActive: false,
          realScreenActive: false,
          onboardingActive: true,
          introActive: true,
          voiceState: "idle",
          muted: false,
        },
    ),
});
export const presenceAction = makeIpcMethod({
  channel: Channels.PRESENCE_ACTION_CHANNEL,
  payload: Schema.Literals(["stop-all", "toggle-mute", "reveal"]),
  result: Schema.Void,
  handler: (action) => Effect.sync(() => desktopPresence()?.sendAction(action)),
});
export const resizePresenceOrb = makeIpcMethod({
  channel: Channels.PRESENCE_RESIZE_ORB_CHANNEL,
  payload: Schema.Number.check(Schema.isFinite()),
  result: Schema.Void,
  handler: (size) => Effect.sync(() => desktopPresence()?.resizeOrb(size)),
});

export const setPresenceGlowInteractive = makeIpcMethod({
  channel: Channels.PRESENCE_GLOW_INTERACTIVE_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: (interactive) =>
    Effect.sync(() => desktopPresence()?.setGlowInteractive(interactive)),
});

export const previewPresenceGlow = makeIpcMethod({
  channel: Channels.PRESENCE_PREVIEW_GLOW_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.presence.previewGlow")(function* () {
    yield* Effect.acquireUseRelease(
      Effect.sync(() => desktopPresence()?.previewGlow()),
      () => Effect.sleep("3 seconds"),
      (finish) => Effect.sync(() => finish?.()),
    );
  }),
});
