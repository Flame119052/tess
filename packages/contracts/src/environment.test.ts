import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentDescriptor,
  repositoryIdentityMatchRank,
  selectRepositoryIdentityMatches,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("repository identity matching", () => {
  const identity = (canonicalKey: string, origin?: string) => ({
    canonicalKey,
    ...(origin === undefined ? {} : { origin: { canonicalKey: origin } }),
  });

  it("ranks the identity's own key above a fork that names it as its origin", () => {
    expect(
      repositoryIdentityMatchRank(identity("github.com/acme/app"), "github.com/acme/app"),
    ).toBe(0);
    expect(
      repositoryIdentityMatchRank(
        identity("github.com/me/app", "github.com/acme/app"),
        "github.com/acme/app",
      ),
    ).toBe(1);
    expect(
      repositoryIdentityMatchRank(identity("github.com/me/app"), "github.com/acme/app"),
    ).toBeNull();
  });

  it("picks the one checkout whose own key matches when a fork also names it", () => {
    const candidates = [
      { name: "fork", identity: identity("github.com/me/app", "github.com/acme/app") },
      { name: "upstream", identity: identity("github.com/acme/app") },
    ];
    expect(
      selectRepositoryIdentityMatches(candidates, ({ identity }) => identity, [
        "github.com/acme/app",
      ]).map(({ name }) => name),
    ).toEqual(["upstream"]);
  });

  it("keeps both forks when neither checkout is the repository itself", () => {
    const candidates = [
      { name: "one", identity: identity("github.com/one/app", "github.com/acme/app") },
      { name: "two", identity: identity("github.com/two/app", "github.com/acme/app") },
    ];
    expect(
      selectRepositoryIdentityMatches(candidates, ({ identity }) => identity, [
        "github.com/acme/app",
      ]).map(({ name }) => name),
    ).toEqual(["one", "two"]);
  });
});
