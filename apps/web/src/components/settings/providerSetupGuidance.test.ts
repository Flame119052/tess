import { describe, expect, it } from "vite-plus/test";

import { providerSetupGuidance } from "./providerSetupGuidance";

describe("providerSetupGuidance", () => {
  it("names the machine and sign-in command for installed CLI providers", () => {
    expect(
      providerSetupGuidance({
        driver: "opencode",
        providerName: "OpenCode",
        machine: "Office Mac",
        installed: true,
      }),
    ).toBe('Run "opencode auth login" on Office Mac to sign in or switch accounts.');
  });

  it("includes installation when the CLI is missing", () => {
    expect(
      providerSetupGuidance({
        driver: "muse",
        providerName: "Muse Code",
        machine: "Dell",
        installed: false,
      }),
    ).toBe('Install Muse Code on Dell and run "muse login" there.');
  });

  it("points OpenDesign at the API key field", () => {
    expect(
      providerSetupGuidance({
        driver: "opendesign",
        providerName: "OpenDesign",
        machine: "Office Mac",
        installed: true,
      }),
    ).toBe(
      "Enter your OpenDesign Go API key under Runtime on Office Mac. OpenCode must also be installed there.",
    );
  });

  it("falls back to the provider name and machine for other agents", () => {
    expect(
      providerSetupGuidance({
        driver: "acpRegistry",
        providerName: "GitHub Copilot",
        machine: "Dell",
        installed: false,
      }),
    ).toBe(
      "Finish signing in to GitHub Copilot on Dell with its own setup steps, then refresh provider status.",
    );
  });
});

it.each([
  ["nexus", "nexus opencode"],
  ["minimaxCode", "mcode login"],
])("shows the local setup for %s", (driver, command) => {
  const guidance = providerSetupGuidance({
    driver,
    providerName: driver,
    machine: "Dell",
    installed: true,
  });
  expect(guidance).toContain(command);
  expect(guidance).toContain("Dell");
});
