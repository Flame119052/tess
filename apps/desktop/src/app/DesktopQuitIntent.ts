import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

export type DesktopQuitIntentKind = "quit" | "shutdown" | "session-end" | "update" | "signal";

export type DesktopQuitMoveIntentKind = Extract<
  DesktopQuitIntentKind,
  "quit" | "shutdown" | "session-end"
>;

export type DesktopQuitDialogIntentKind = Extract<DesktopQuitIntentKind, "quit" | "shutdown">;

export interface DesktopQuitIntentCopy {
  readonly moveReason: string;
}

export interface DesktopQuitDialogCopy extends DesktopQuitIntentCopy {
  readonly moveButton: string;
  readonly overrideButton: string;
  readonly detail: string;
  readonly failureMessage: string;
  readonly failureDetail: string;
}

const MOVE_REASONS: Record<DesktopQuitMoveIntentKind, string> = {
  quit: "The user is quitting Tess.",
  shutdown: "The active computer is shutting down.",
  "session-end": "The active computer's session is ending.",
};

const dialogCopy = {
  quit: () => ({
    moveReason: MOVE_REASONS.quit,
    moveButton: m(msg("Move Tess and quit")),
    overrideButton: m(msg("Quit anyway")),
    detail: m(msg("Move Tess to a linked computer to keep working after you quit this app.")),
    failureMessage: m(msg("Tess could not move before quitting.")),
    failureDetail: m(msg("No linked computer took over in time. You can quit Tess anyway.")),
  }),
  shutdown: () => ({
    moveReason: MOVE_REASONS.shutdown,
    moveButton: m(msg("Move Tess and shut down")),
    overrideButton: m(msg("Shut down anyway")),
    detail: m(
      msg(
        "Shutdown is paused so Tess can save her work and move to another linked computer. The system may not wait indefinitely.",
      ),
    ),
    failureMessage: m(msg("Tess could not move before shutdown.")),
    failureDetail: m(msg("No linked computer took over in time. You can shut down anyway.")),
  }),
};

export function desktopQuitIntentCopy(
  intentKind: DesktopQuitMoveIntentKind,
): DesktopQuitIntentCopy {
  return { moveReason: MOVE_REASONS[intentKind] };
}

export function desktopQuitDialogCopy(
  intentKind: DesktopQuitDialogIntentKind,
): DesktopQuitDialogCopy {
  return dialogCopy[intentKind]();
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isActiveLocalOwner<T>(
  status: T,
): status is T & { readonly activeHostId: string; readonly localHostId: string } {
  if (!isRecord(status)) return false;
  return (
    isNonEmptyString(status.activeHostId) &&
    isNonEmptyString(status.localHostId) &&
    status.activeHostId === status.localHostId
  );
}

export function hasMovedAwayFrom(status: unknown, localHostId: string): boolean {
  if (!isRecord(status)) return false;
  return isNonEmptyString(status.activeHostId) && status.activeHostId !== localHostId;
}
