import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { AuthAccessWriteScope, AuthProvidersManageScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";
import { EnvironmentId } from "./baseSchemas.ts";
import { PeerLink, peerLinkProviderLoginSync, type PeerLinkSummary } from "./peerLink.ts";

const PeerLinkSummaryBeforeSlow = Schema.Struct({
  ...PeerLink.fields,
  status: Schema.Literals(["reachable", "unreachable", "expired"]),
  threadImport: Schema.optionalKey(Schema.Boolean),
});
const decodeBeforeSlow = Schema.decodeUnknownSync(PeerLinkSummaryBeforeSlow);

describe("PeerLinkSummary", () => {
  it("requires both link and provider authority to change sign-in sharing", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.peerLinksSetProviderLoginSync, undefined)).toEqual([
      AuthAccessWriteScope,
      AuthProvidersManageScope,
    ]);
  });

  it("does not infer login sharing from an older link", () => {
    expect(peerLinkProviderLoginSync({})).toBe(false);
  });

  it("still decodes in a client from before slow links were marked", () => {
    const now = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");
    const fromNewServer: unknown = {
      environmentId: EnvironmentId.make("environment-box"),
      label: "Box",
      urls: ["http://100.64.0.2:3773"],
      access: "full-access",
      linkedAt: now,
      expiresAt: DateTime.add(now, { days: 30 }),
      lastReachedAt: now,
      lastError: null,
      status: "unreachable",
      slow: true,
    } satisfies PeerLinkSummary;
    const older = decodeBeforeSlow(fromNewServer);
    expect(older.status).toBe("unreachable");
  });
});
