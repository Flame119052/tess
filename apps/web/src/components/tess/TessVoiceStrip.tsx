import { useGT } from "gt-react";
import { useLocation } from "@tanstack/react-router";
import { MicIcon, MicOffIcon, VolumeXIcon, XIcon } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";

import { requestMicrophone } from "../../speech/requestMicrophone";
import { useTessVoiceCoordinator } from "../../speech/useTessVoiceCoordinator";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { TessOrbMini } from "./TessOrb";

type TessVoice = ReturnType<typeof useTessVoiceCoordinator>;

// Both strip variants can be on screen together (sidebar plus Home), but the coordinator owns
// the microphone and wake-word listener, so exactly one instance exists per app shell.
const TessVoiceContext = createContext<TessVoice | null>(null);

export function TessVoiceProvider({ children }: { readonly children: ReactNode }) {
  const tess = useTessVoiceCoordinator();
  return <TessVoiceContext.Provider value={tess}>{children}</TessVoiceContext.Provider>;
}

export function useTessVoice(): TessVoice | null {
  return useContext(TessVoiceContext);
}

function usePhaseLabel(tess: TessVoice): string {
  const gt = useGT();
  switch (tess.state.phase) {
    case "listening":
      return gt`I'm listening…`;
    case "thinking":
      return gt`Thinking…`;
    case "speaking":
      return gt`Speaking`;
    case "muted":
      return gt`Muted`;
    case "standby":
      return gt`Listening for “Hey Tess”`;
    default:
      return tess.settings.tessWakeWordEnabled ? gt`Listening for “Hey Tess”` : gt`Not listening for “Hey Tess”`;
  }
}

function MuteButton({ tess }: { readonly tess: TessVoice }) {
  const gt = useGT();
  return (
    <Button
      type="button"
      size="icon-xs"
      variant={tess.state.muted ? "destructive" : "ghost"}
      aria-label={tess.state.muted ? gt`Unmute Tess microphone` : gt`Mute Tess microphone`}
      onClick={tess.toggleMute}
    >
      {tess.state.muted ? <MicOffIcon /> : <MicIcon />}
    </Button>
  );
}

function StopSpeakingButton({ tess }: { readonly tess: TessVoice }) {
  const gt = useGT();
  if (tess.state.phase !== "speaking") return null;
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="secondary"
      aria-label={gt`Stop Tess speaking`}
      onClick={tess.stopSpeaking}
    >
      <VolumeXIcon />
    </Button>
  );
}

function ErrorLine({ tess }: { readonly tess: TessVoice }) {
  const gt = useGT();
  if (!tess.state.error) return null;
  const raw = tess.state.error.toLocaleLowerCase();
  const blocked =
    raw.includes("permission") ||
    raw.includes("notallowed") ||
    raw.includes("not allowed") ||
    raw.includes("not supported") ||
    raw.includes("dismissed");
  const allow = async () => {
    try {
      const stream = await requestMicrophone("");
      stream.getTracks().forEach((track) => track.stop());
      tess.clearError();
    } catch {
      // The original calm error line stays in place when the browser still refuses.
    }
  };
  return (
    <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">
        {blocked ? gt`Microphone is blocked` : tess.state.error}
      </span>
      {blocked ? (
        <Button type="button" size="xs" variant="ghost" onClick={() => void allow()}>
          {gt`Allow`}
        </Button>
      ) : null}
      <button
        type="button"
        aria-label={gt`Dismiss voice error`}
        onClick={tess.clearError}
        className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

export function TessVoiceStrip({ variant }: { readonly variant: "sidebar" | "home" }) {
  const tess = useTessVoice();
  if (tess === null) return null;
  return variant === "sidebar" ? <SidebarStrip tess={tess} /> : <HomeStrip tess={tess} />;
}

function StateLine({
  tess,
  center = false,
}: {
  readonly tess: TessVoice;
  readonly center?: boolean;
}) {
  const label = usePhaseLabel(tess);
  const className = center
    ? "rounded-sm text-center text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    : "min-w-0 flex-1 truncate rounded-sm text-left text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
  return <span className={className}>{label}</span>;
}

function SidebarStrip({ tess }: { readonly tess: TessVoice }) {
  const isHome = useLocation({ select: (location) => location.pathname === "/" });
  return (
    <div className="flex flex-col gap-1 px-1 pb-1">
      <div className="flex items-center gap-1.5">
        <TessOrbMini phase={tess.state.phase} size={15} />
        <StateLine tess={tess} />
        <StopSpeakingButton tess={tess} />
        <MuteButton tess={tess} />
      </div>
      {!isHome ? <ErrorLine tess={tess} /> : null}
    </div>
  );
}

function HomeStrip({ tess }: { readonly tess: TessVoice }) {
  const gt = useGT();
  const wakeEnabled = tess.settings.tessWakeWordEnabled;

  return (
    <div className="mt-5 flex flex-col items-center gap-3">
      {!wakeEnabled ? (
        <div className="tess-home-card flex items-center gap-3 rounded-full px-4 py-2">
          <span className="text-sm text-muted-foreground">{gt`Let Tess listen`}</span>
          <Switch
            aria-label={gt`Let Tess listen`}
            checked={wakeEnabled}
            onCheckedChange={(on) => {
              if (on !== wakeEnabled) tess.toggleWakeWord();
            }}
          />
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <StateLine tess={tess} center />
        <StopSpeakingButton tess={tess} />
        <MuteButton tess={tess} />
      </div>
      <ErrorLine tess={tess} />
    </div>
  );
}
