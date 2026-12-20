import { describe, expect, it } from "vite-plus/test";

import { CodexInstallationError } from "../CodexInstallation.ts";
import { managedResolveFailureKind } from "./CodexManagedProvider.ts";

const errno = (code: string) => Object.assign(new Error(`read ${code}`), { code });

const failure = (input: { readonly detail: string; readonly cause?: unknown }) =>
  new CodexInstallationError({
    operation: "resolve",
    detail: input.detail,
    ...(input.cause === undefined ? {} : { cause: input.cause }),
  });

describe("managedResolveFailureKind", () => {
  it("is missing only when the managed record is positively absent", () => {
    expect(
      managedResolveFailureKind(
        failure({
          detail: "Codex is not installed in Tess. Install it to continue.",
          cause: errno("ENOENT"),
        }),
      ),
    ).toBe("missing");
  });

  it("is transient when the machine could not answer", () => {
    expect(
      managedResolveFailureKind(
        failure({
          detail: "Codex is not installed in Tess. Install it to continue.",
          cause: errno("EMFILE"),
        }),
      ),
    ).toBe("transient");
    // A local binary that exists but could not be verified stays transient even
    // though the managed record behind it is absent.
    expect(
      managedResolveFailureKind(
        failure({
          detail:
            "Couldn't verify the local Codex install just now. The machine may be busy — refresh to try again.",
          cause: failure({
            detail: "Codex is not installed in Tess. Install it to continue.",
            cause: errno("ENOENT"),
          }),
        }),
      ),
    ).toBe("transient");
  });

  it("is invalid for a recorded install that is broken, unsupported, or unreadable", () => {
    expect(
      managedResolveFailureKind(
        failure({ detail: "The managed Codex package is incomplete. Reinstall Codex." }),
      ),
    ).toBe("invalid");
    expect(
      managedResolveFailureKind(
        failure({
          detail: "Codex is not installed in Tess. Install it to continue.",
          cause: errno("EACCES"),
        }),
      ),
    ).toBe("invalid");
  });
});
