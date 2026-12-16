import { useMessages, useGT } from "gt-react";
import { useEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronRightIcon,
  FingerprintIcon,
  LaptopIcon,
  NotebookTextIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useTessEntityHost } from "~/state/tessEntity";
import { useOptionalSettingsScope } from "../settings/SettingsScopeContext";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import * as Option from "effect/Option";
import { TessControlCenter } from "../TessControlCenter";
import { TessMindSettingsPanel } from "../settings/TessMindSettingsPanel";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { TessPrivacySettingsSection } from "../settings/TessPrivacySettingsSection";
import { TessRuntimeSettingsSection } from "../settings/TessRuntimeSettingsSection";
import { tessSections, tessSettingsHost } from "./settingsMap";
import { useRenderedTessTarget } from "./useRenderedTessTarget";
import { ProjectPreferences } from "./PreviewPreferences";

function Operations({ section }: { section: "privacy" | "runtime" }) {
  const host = useTessEntityHost();
  const gt = useGT();
  const scope = useOptionalSettingsScope();
  const primary = usePrimaryEnvironmentId();
  const { environmentId, owner } = tessSettingsHost(host, scope?.target?.environmentId, primary);
  const environment = useEnvironment(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const machine = owner ?? environment?.label;
  return (
    <>
      {machine && prepared ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Tess runs on ${{ machine }}`}
        </p>
      ) : null}
      {section === "privacy" ? (
        <TessPrivacySettingsSection key={prepared?.environmentId} prepared={prepared} />
      ) : (
        <TessRuntimeSettingsSection key={prepared?.environmentId} prepared={prepared} />
      )}
    </>
  );
}

export function DeskSettings() {
  const gt = useGT();
  const m = useMessages();
  const target = useRenderedTessTarget();
  const section = target?.key;
  const navigate = useNavigate();
  const sectionRef = useRef<HTMLSpanElement>(null);
  const indexRef = useRef<HTMLDivElement>(null);
  const previousSection = useRef<typeof section>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move keyboard focus to the newly opened settings page
  useEffect(() => {
    if (section) {
      sectionRef.current?.focus({ preventScroll: true });
    } else if (previousSection.current) {
      indexRef.current
        ?.querySelector<HTMLButtonElement>(`[data-tess-option="${previousSection.current}"]`)
        ?.focus();
    }
    previousSection.current = section;
  }, [section]);
  if (!target) {
    const marks = [FingerprintIcon, LaptopIcon, NotebookTextIcon, SlidersHorizontalIcon];
    return (
      <SettingsPageContainer>
        <div className="@container/tess-options">
          <div
            data-tess-index=""
            ref={indexRef}
            className="grid gap-x-12 gap-y-8 @min-[43rem]/tess-options:grid-cols-2"
          >
            {tessSections.map(({ title, entries }, i) => {
              const Mark = marks[i] ?? SlidersHorizontalIcon;
              return (
                <section key={title} className="min-w-0">
                  <h2 className="mb-1 flex items-center gap-2 border-b border-border/70 px-2 pb-3 text-sm font-semibold">
                    <Mark aria-hidden="true" className="size-4 text-foreground/75" />
                    {m(title)}
                  </h2>
                  {entries.map(([id, name, detail]) => (
                    <button
                      type="button"
                      key={id}
                      data-tess-option={id}
                      disabled={id === "personal" || id === "coordinators"}
                      onClick={() => {
                        void navigate({
                          to: "/settings/tess",
                          hash: `tess-${id}`,
                          hashScrollIntoView: false,
                          search: true,
                          state: { fromTessSettingsIndex: true },
                        });
                      }}
                      aria-description={m(detail)}
                      className="group/option flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-start enabled:hover:bg-muted/60 disabled:cursor-default disabled:text-muted-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span className="min-w-0 flex-1 text-sm">{m(name)}</span>
                      {id === "personal" || id === "coordinators" ? (
                        <span className="text-xs text-muted-foreground">{gt`Coming soon`}</span>
                      ) : (
                        <ChevronRightIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground/55 group-hover/option:text-foreground"
                        />
                      )}
                    </button>
                  ))}
                </section>
              );
            })}
          </div>
        </div>
      </SettingsPageContainer>
    );
  }
  const focus = (
    <span
      id={target.id}
      ref={sectionRef}
      tabIndex={-1}
      className="sr-only"
      role="heading"
      aria-level={1}
    >
      {m(target.title)}
    </span>
  );
  if (
    section === "memory" ||
    section === "profile" ||
    section === "context" ||
    section === "dreams" ||
    section === "home" ||
    section === "improve" ||
    section === "models"
  )
    return <TessMindSettingsPanel header={focus} section={section} key={section} />;
  return (
    <SettingsPageContainer key={section}>
      {focus}
      {section === "personal" || section === "coordinators" ? (
        <SettingsSection variant="plain" title={m(target.title)}>
          <ProjectPreferences coordinators={section === "coordinators"} />
        </SettingsSection>
      ) : section === "runtime" || section === "privacy" ? (
        <Operations section={section} />
      ) : section === "approvals" ||
        section === "computer" ||
        section === "workspace" ||
        section === "browser" ? (
        <>
          <TessControlCenter section={section} />
          {section === "computer" || section === "browser" ? (
            <p className="px-3 text-xs leading-relaxed text-muted-foreground sm:px-4">
              {gt`Applies to the primary machine.`}
            </p>
          ) : null}
        </>
      ) : null}
    </SettingsPageContainer>
  );
}
