import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** Devin's hosted API server; only its credentials are sent to its quota endpoint. */
export const DEVIN_ORIGIN = "https://server.codeium.com";
export const DEVIN_API_KEY_ENV = "WINDSURF_API_KEY";

const PoolAccount = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("devin"),
    disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
    api_key: Schema.optional(Schema.NullOr(Schema.String)),
    session_token: Schema.optional(Schema.NullOr(Schema.String)),
    user_name: Schema.optional(Schema.NullOr(Schema.String)),
    plan: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodePoolAccount = Schema.decodeUnknownOption(PoolAccount);

export interface DevinPoolAccount {
  readonly file: string;
  readonly key: Redacted.Redacted<string>;
  /** A first name only: emails and ids never leave the account file. */
  readonly firstName: string | undefined;
  readonly plan: string | undefined;
}

export function devinHome(environment: NodeJS.ProcessEnv, fallback: string): string {
  return environment.HOME || environment.USERPROFILE || fallback;
}

export function devinDataDirectory(
  environment: NodeJS.ProcessEnv,
  home: string,
  path: Path.Path,
): string {
  return (
    environment.DEVIN_DATA_DIR ||
    path.join(environment.XDG_DATA_HOME || path.join(home, ".local", "share"), "devin")
  );
}

export function devinAccountsDirectory(
  configured: string | undefined,
  home: string,
  path: Path.Path,
): string {
  return configured || path.join(home, ".config", "devin-cli-proxy", "accounts");
}

/** A first name from `user_name`, never an email address or anything else identifying. */
function firstName(userName: string | null | undefined): string | undefined {
  const first = userName?.trim().split(/\s+/, 1)[0];
  return first && !first.includes("@") && /^[\p{L}\p{M}'’.-]{1,32}$/u.test(first)
    ? first
    : undefined;
}

function parseDevinPoolAccount(file: string, text: string): DevinPoolAccount | undefined {
  const parsed = Option.getOrUndefined(decodePoolAccount(text));
  if (parsed === undefined || parsed.disabled === true) return undefined;
  // devin-cli-proxy's own account picker signs quota checks with `api_key`.
  const key = parsed.api_key?.trim() || parsed.session_token?.trim();
  if (!key) return undefined;
  return {
    file,
    key: Redacted.make(key),
    firstName: firstName(parsed.user_name),
    plan: parsed.plan?.trim() || undefined,
  };
}

/** The `*.json` account files in a devin-cli-proxy accounts folder, sorted; none when absent. */
export const listDevinPoolAccountFiles = Effect.fn("DevinCredentials.listPoolAccountFiles")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return names
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(directory, name));
  },
);

export const readDevinPoolAccounts = Effect.fn("DevinCredentials.readPoolAccounts")(function* (
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const accounts = yield* Effect.forEach(
    files,
    (file) =>
      fs.readFileString(file).pipe(
        Effect.map((text) => parseDevinPoolAccount(file, text)),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 4 },
  );
  return accounts.filter((account) => account !== undefined);
});

function parseDevinCredentialsToml(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*([a-z_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (!match) continue;
    try {
      const literal = match[2]!;
      const value: unknown = literal.startsWith("'") ? literal.slice(1, -1) : JSON.parse(literal);
      if (typeof value === "string") values.set(match[1]!, value);
    } catch {}
  }
  return values;
}

/**
 * Devin's saved login. `missing` is a file that isn't there; `unreadable` is any other
 * read failure, which says nothing about the sign-in.
 */
export const readDevinSavedLogin = Effect.fn("DevinCredentials.readSavedLogin")(function* (
  dataDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(dataDirectory, "credentials.toml")).pipe(
    Effect.map((text) => {
      const values = parseDevinCredentialsToml(text);
      const key = values.get("windsurf_api_key")?.trim();
      return {
        _tag: "read" as const,
        apiServerUrl: values.get("api_server_url")?.trim(),
        key: key ? Redacted.make(key) : undefined,
      };
    }),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound"
          ? ({ _tag: "missing" } as const)
          : ({ _tag: "unreadable" } as const),
      ),
    ),
  );
});
