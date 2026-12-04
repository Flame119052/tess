import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Where the desktop's removed T3 Connect sign-in kept its account cache. */
const CLERK_DIRECTORY = "clerk";

/**
 * T3 Connect is gone from this fork, so its account cache is dead weight, and a stale one can
 * still describe an account that no longer exists. Relay clients are not cleaned up here: the
 * ledger stops the processes a previous server left behind and then forgets their entries.
 */
export const removeConnectState = Effect.fn("connect.remove_state")(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clerkDirectory = path.join(stateDir, CLERK_DIRECTORY);
  yield* fileSystem.remove(clerkDirectory, { recursive: true, force: true }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not remove the T3 Connect account cache", {
        path: clerkDirectory,
        cause,
      }),
    ),
  );
});
