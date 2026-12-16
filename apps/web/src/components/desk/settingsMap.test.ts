import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { tessSettingsHost } from "./settingsMap";

it("uses the active Tess host through its forwarding connection even when a different settings scope is selected", () => {
  const primary = EnvironmentId.make("primary");
  const remote = EnvironmentId.make("remote");
  expect(
    tessSettingsHost(
      { prepared: { environmentId: primary }, activeHost: { label: "Office" } },
      remote,
      primary,
    ),
  ).toEqual({ environmentId: primary, owner: "Office" });
});

it("applies the selected machine before the primary fallback and clears the old owner label when disconnected", () => {
  const primary = EnvironmentId.make("primary");
  const remote = EnvironmentId.make("remote");
  const disconnected = { prepared: null, activeHost: { label: "Office" } };
  expect(tessSettingsHost(disconnected, remote, primary)).toEqual({
    environmentId: remote,
    owner: undefined,
  });
  expect(tessSettingsHost(disconnected, undefined, primary)).toEqual({
    environmentId: primary,
    owner: undefined,
  });
  expect(tessSettingsHost(disconnected, undefined, null)).toEqual({
    environmentId: null,
    owner: undefined,
  });
});
