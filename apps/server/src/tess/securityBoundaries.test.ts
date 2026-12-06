// @effect-diagnostics nodeBuiltinImport:off -- audit registration and authorization wiring without serving requests.
import * as NodeFS from "node:fs";
import { expect, it } from "vite-plus/test";

const source = (relative: string) =>
  NodeFS.readFileSync(new URL(relative, import.meta.url), "utf8");

it("registers Tess peer routes exclusively behind full-access admission", () => {
  for (const file of ["./http.ts", "./activeHostHttp.ts", "./callerDevices/http.ts"]) {
    expect(source(file), file).not.toMatch(/\.access\s*===\s*"read-only"/);
  }
});

it("checks the regular settings patch scopes before active-host settings changes", () => {
  const operation = source("./activeHostHttp.ts").split('case "settingsUpdate":')[1]!;
  expect(operation.indexOf("requiredScopesForServerSettingsPatch(patch)")).toBeGreaterThan(0);
  expect(operation.indexOf("requiredScopesForServerSettingsPatch(patch)")).toBeLessThan(
    operation.indexOf("settings.updateSettings(patch)"),
  );
});

it("keeps credential files outside ordinary Entity artifact replication", () => {
  expect(source("./entity/TessEntityStateProvider.ts")).not.toContain("fallback-auth.json");
});

it("sets a local access scope at fallback credential registration", () => {
  const route = source("./http.ts").split("const entityAuthRegisterRoute")[1]!;
  expect(route.split("const entityAuthChallengeRoute")[0]).toContain("admitCredentialRegistration");
});

it("requires access management for caller-device grant changes", () => {
  const http = source("./callerDevices/http.ts");
  for (const route of ["grantRoute", "revokeRoute"]) {
    expect(http.split(`const ${route} =`)[1]!.split("const ")[1]).toContain(
      "admitOwner(AuthAccessWriteScope)",
    );
  }
});

it("releases each intent judgment's isolated subscription session", () => {
  const intent = source("./TessIntentDecisionService.ts");
  expect(intent).not.toContain('sessionId: "tess-intent-decision"');
  expect(intent).toContain("subscription.closeSession(sessionId)");
});

it("sets a deadline while waiting for the first voice-engine heartbeat", () => {
  expect(source("../speech/TessVoiceSidecar.ts")).toContain(
    "clock.currentTimeMillisUnsafe() - (heartbeatAt ?? startedAtMs)",
  );
});

it("authenticates peer writes as an enrolled member before applying changes", () => {
  const http = source("./http.ts");
  for (const operation of [
    "peerHeartbeat",
    "peerWriteLease",
    "peerAppendChanges",
    "peerReceiveSecretHandoff",
  ]) {
    expect(http).toMatch(new RegExp(`\\.${operation}\\([^\\n]*sender`));
  }
});

it("retains an existing enrolled device pin by default", () => {
  expect(source("../identity/IdentityVerificationService.ts")).toContain(
    "Device key replacement requires fresh pairing",
  );
});

it("limits peer inference to the target's configured model choices", () => {
  expect(source("./http.ts")).toContain("model_not_configured_on_target");
});

it("requires local machine approval before accepting peer setup", () => {
  expect(source("./http.ts")).toContain("local_machine_approval_required");
});

it("requires fresh local presence before provisioning fallback credentials", () => {
  expect(source("./http.ts")).toContain("verifyCredentialRegistrationPresence");
});

it("uses trusted device records when choosing fallback confirmation", () => {
  expect(source("./TessRuntimeService.ts")).not.toContain("device.camera !== true");
});

it("issues renewable voice-only sessions and clears abandoned engine sessions", () => {
  const voice = source("../speech/TessVoiceSidecar.ts");
  expect(voice).toContain("scopes: [AuthTessVoiceScope]");
  expect(voice).toContain("ttl: VOICE_SESSION_TTL");
  expect(voice).toContain("sweepVoiceSessions");
});

it("serializes grant transactions and rechecks after active-use enrollment", () => {
  const grants = source("./callerDevices/TessCallerDeviceGrants.ts");
  expect(grants).toContain("updateGrants");
  expect(grants).not.toContain("Could not save the caller-device revocation.");
  expect(grants).toMatch(/Ref\.update\(activeRef[^\n]*\n\s*const stillGranted/);
});

it("binds signed caller requests to one target and persists replay prevention", () => {
  const grants = source("./callerDevices/TessCallerDeviceGrants.ts");
  expect(grants).toContain("request.targetEnvironmentId");
  expect(grants).toContain("persistReplayWindow");
});

it("excludes unsafe native tools from background subscriptions", () => {
  expect(source("./TessSubscriptionAdapter.ts")).toContain("background_tools_unavailable");
});

it("moves connector configuration and never exports a redaction marker as a key", () => {
  const state = source("./entity/TessEntityStateProvider.ts");
  expect(state).toContain("tessConnectors:");
  expect(state).toContain("tess-connector-");
  expect(state).toContain("apiKey !== SECRET_REDACTED");
});

it("spawns the voice sidecar in an owned process group", () => {
  expect(source("../speech/TessVoiceSidecar.ts")).toContain("detached: ownProcessGroup");
});

it("requires the caller-device router and bounds consumed attestations", () => {
  const runtime = source("./TessRuntimeService.ts");
  expect(runtime).not.toContain("Effect.serviceOption(TessDeviceToolRouter.TessDeviceToolRouter)");
  expect(runtime).toContain("MAX_CALLER_ATTESTATIONS");
});
