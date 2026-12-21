import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ProviderSetupGuidanceInput {
  readonly driver: string;
  readonly providerName: string;
  /** The machine that runs the provider. */
  readonly machine: string;
  readonly installed: boolean;
}

/**
 * Plain-English next step for a provider with no in-app install or sign-in. Known providers
 * name the machine and the CLI command or settings field to use there.
 */
export function providerSetupGuidance(
  input: ProviderSetupGuidanceInput,
  resolve: MessageResolver = m,
): string {
  const { driver, providerName, machine, installed } = input;
  switch (driver) {
    case "nexus":
      return resolve(
        msg`On ${{ machine }}, install OpenCode and the Nexus CLI, sign in under Sharing & access, then run "nexus opencode" and refresh.`,
      );
    case "minimaxCode":
      return resolve(
        msg`On ${{ machine }}, install MiniMax Code if needed, run "mcode login" and refresh.`,
      );
    case "opencode":
      return installed
        ? resolve(msg`Run "opencode auth login" on ${{ machine }} to sign in or switch accounts.`)
        : resolve(msg`Install OpenCode on ${{ machine }} and run "opencode auth login" there.`);
    case "opendesign":
      return resolve(
        msg`Enter your OpenDesign Go API key under Runtime on ${{ machine }}. OpenCode must also be installed there.`,
      );
    case "devin":
      return installed
        ? resolve(
            msg`Run "devin auth login" on ${{ machine }}, or add Devin API key below to switch accounts.`,
          )
        : resolve(
            msg`Install Devin CLI on ${{ machine }}, then run "devin auth login" or add Devin API key below.`,
          );
    case "muse":
      return installed
        ? resolve(msg`Run "muse login" on ${{ machine }} to sign in or switch accounts.`)
        : resolve(msg`Install Muse Code on ${{ machine }} and run "muse login" there.`);
    case "pi":
      return installed
        ? resolve(msg`Run "pi" on ${{ machine }} and use /login to sign in or switch accounts.`)
        : resolve(msg`Install Pi on ${{ machine }}, then run "pi" and use /login there.`);
    case "fx":
      return installed
        ? resolve(msg`Run "fx login" on ${{ machine }} to sign in or switch accounts.`)
        : resolve(msg`Install fx on ${{ machine }} and run "fx login" there.`);
    case "qoder":
      return installed
        ? resolve(
            msg`Run "qodercli login" on ${{ machine }} or enter a Qoder personal access token below.`,
          )
        : resolve(msg`Install Qoder CLI on ${{ machine }}, then run "qodercli login".`);
    case "kiro":
      return installed
        ? resolve(
            msg`Run "kiro-cli login" on ${{ machine }}, or add Kiro API key below to switch accounts.`,
          )
        : resolve(
            msg`Install Kiro CLI on ${{ machine }}, then run "kiro-cli login" or add Kiro API key below.`,
          );
    case "mistral":
      return installed
        ? resolve(msg`Sign in to Mistral Vibe on ${{ machine }}, or add Mistral API key below.`)
        : resolve(
            msg`Install Mistral Vibe on ${{ machine }}, then sign in there or add Mistral API key below.`,
          );
    case "cursor":
      return resolve(
        msg`Sign in with Grok Build on ${{ machine }}, or add Grok Build API key below.`,
      );
    case "codex":
      return installed
        ? resolve(msg`Run "codex login" on ${{ machine }} to sign in or switch accounts.`)
        : resolve(
            msg`Install Codex CLI on ${{ machine }} and run "codex login" there, or update Tess to connect it here.`,
          );
    case "claudeAgent":
      return installed
        ? resolve(msg`Run "claude auth login" on ${{ machine }} to sign in or switch accounts.`)
        : resolve(
            msg`Install Claude Code on ${{ machine }} and run "claude auth login" there, or update Tess to connect it here.`,
          );
    case "antigravity":
      return resolve(
        msg`Install the Antigravity runtime and sign in with Google on ${{ machine }} in Settings.`,
      );
    default:
      return resolve(
        msg`Finish signing in to ${{ provider: providerName }} on ${{ machine }} with its own setup steps, then refresh provider status.`,
      );
  }
}
