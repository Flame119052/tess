import * as Channels from "../ipc/channels.ts";

const overlays = new Map<
  number,
  { readonly frame: () => unknown; readonly url: () => string; readonly expectedUrl: string }
>();
const readChannels = new Set([
  Channels.GET_APP_BRANDING_CHANNEL,
  Channels.GET_SYSTEM_LOCALE_CHANNEL,
  Channels.GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
  Channels.GET_PRIMARY_PASTE_ENABLED_CHANNEL,
  Channels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  Channels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
  Channels.GET_HOST_ENVIRONMENT_ID_CHANNEL,
  Channels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  Channels.GET_CLIENT_SETTINGS_CHANNEL,
  Channels.PRESENCE_GET_STATE_CHANNEL,
  Channels.PRESENCE_ACTION_CHANNEL,
  Channels.PRESENCE_RESIZE_ORB_CHANNEL,
  Channels.PRESENCE_GLOW_INTERACTIVE_CHANNEL,
]);

export function registerPresenceOverlay(
  id: number,
  entry: {
    readonly frame: () => unknown;
    readonly url: () => string;
    readonly expectedUrl: string;
  },
) {
  overlays.set(id, entry);
  return () => overlays.delete(id);
}

export function isPresenceOverlaySender(
  event: { readonly sender: { readonly id: number }; readonly senderFrame?: unknown },
  channel: string,
) {
  const overlay = overlays.get(event.sender.id);
  return (
    overlay !== undefined &&
    overlay.frame() === event.senderFrame &&
    overlay.url() === overlay.expectedUrl &&
    readChannels.has(channel)
  );
}
