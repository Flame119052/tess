import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

// A connected host forwards to the current owner. Only fall back to the selected machine if there is no host connection.
export function tessSettingsHost(
  host: { prepared: { environmentId: EnvironmentId } | null; activeHost: { label: string } | null },
  selected: EnvironmentId | undefined,
  primary: EnvironmentId | null,
) {
  return {
    environmentId: host.prepared?.environmentId ?? selected ?? primary,
    owner: host.prepared ? host.activeHost?.label : undefined,
  };
}

export const tessSections = [
  {
    title: msg("You and Tess"),
    entries: [
      [
        "profile",
        msg("Personal profile"),
        msg("Names and preferences"),
        msg("Tess traits personal preferences"),
      ],
      [
        "privacy",
        msg("Privacy and retention"),
        msg("Voice history and alerts"),
        msg(
          "Tess erase sensor microphone notifications priority interruptions queues recordings disk limits",
        ),
      ],
      [
        "personal",
        msg("Project instructions"),
        msg("Rules for each Space"),
        msg("Tess project instructions AGENTS.md learn visits quiet sidebar locked suggestions"),
      ],
      [
        "coordinators",
        msg("Space coordinators"),
        msg("Who leads each project"),
        msg("Tess identities names coordinator handoff"),
      ],
    ],
  },
  {
    title: msg("Computer access"),
    entries: [
      [
        "computer",
        msg("Computer use"),
        msg("Screen and input"),
        msg("Tess control screen desktop task"),
      ],
      [
        "browser",
        msg("Browser pairing"),
        msg("Sites and sessions"),
        msg("Tess control browser pairing extension"),
      ],
      [
        "workspace",
        msg("Private workspace"),
        msg("Prepare in the background"),
        msg("Tess control hidden preparation"),
      ],
      [
        "approvals",
        msg("Action approvals"),
        msg("Requests for permission"),
        msg("Tess control permissions confirmation"),
      ],
    ],
  },
  {
    title: msg("Memory and learning"),
    entries: [
      [
        "memory",
        msg("Saved memories"),
        msg("Inspect or forget"),
        msg("Tess recall remember forget"),
      ],
      [
        "context",
        msg("What Tess can see"),
        msg("Context policy"),
        msg("Tess context visibility access"),
      ],
      [
        "improve",
        msg("Learning controls"),
        msg("Allow or pause changes"),
        msg("Tess learn improvements RSI review self improvement"),
      ],
      [
        "dreams",
        msg("Change history"),
        msg("Review past decisions"),
        msg("Tess past changes history review journal"),
      ],
    ],
  },
  {
    title: msg("Models and services"),
    entries: [
      [
        "runtime",
        msg("Tess services"),
        msg("Voice and connections"),
        msg("Tess runtime voice model model selection overrides connectors background"),
      ],
      ["models", msg("Background models"), msg("Cloud, local or off"), msg("Tess model roles")],
      [
        "home",
        msg("Home repository"),
        msg("Files and changes"),
        msg("Tess files accepted changes"),
      ],
    ],
  },
] as const;

export const tessTargets = tessSections.flatMap(({ entries }) =>
  entries.map(([key, title, detail, terms]) => ({
    key,
    id: `tess-${key}` as const,
    title,
    to: "/settings/tess" as const,
    searchTerms: [detail, terms],
  })),
);

export function tessTarget(hash: string) {
  const anchor = hash.replace(/^#/, "");
  return tessTargets.find((t) => t.id === anchor);
}
