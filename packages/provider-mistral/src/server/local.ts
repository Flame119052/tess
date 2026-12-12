// oxlint-disable effecttsgo/node-builtin-import -- Vibe's native files need POSIX open flags and its exact SHA-256 cache identity.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export function vibeHome(env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || NodeOS.homedir();
  return NodePath.resolve(expandHomePath(env.VIBE_HOME?.trim() || "~/.vibe", home));
}

export async function resolveVibeBinary(
  override: string,
  env: NodeJS.ProcessEnv,
  os: NodeJS.Platform,
  arch: NodeJS.Architecture,
) {
  const home = env.HOME || env.USERPROFILE || NodeOS.homedir();
  if (override) return expandHomePath(override, home);
  const root = NodePath.join(home, ".t3", "tools", "mistral-vibe");
  const platform = os === "win32" ? "windows" : os;
  const architecture = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  const binary = os === "win32" ? "vibe-acp.exe" : "vibe-acp";
  const versions = (await NodeFSP.readdir(root).catch(() => []))
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const version of versions) {
    const path = NodePath.join(root, version, `${platform}-${architecture}`, binary);
    if (
      (await NodeFSP.stat(path)
        .then((s) => s.isFile())
        .catch(() => false)) &&
      (await NodeFSP.access(path, NodeFS.constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return path;
  }
  return "vibe-acp";
}

const Cache = Schema.Record(
  Schema.String,
  Schema.Struct({
    stored_at_timestamp: Schema.Number,
    payload: Schema.Unknown,
  }),
);
const Whoami = Schema.Struct({
  plan_name: Schema.String,
  has_paid_vibe_entitlement: Schema.Boolean,
  customer_id: Schema.optional(Schema.String),
});
const Models = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      aliases: Schema.optional(Schema.Array(Schema.String)),
      recommended: Schema.optional(Schema.Boolean),
      parameters: Schema.optional(
        Schema.Struct({
          reasoning: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
});

const decodeCache = Schema.decodeUnknownSync(Cache);
const isWhoami = Schema.is(Whoami);
const isCatalog = Schema.is(Models);
// Vibe fetches its model list here; the credential never goes to a cache- or config-supplied URL.
const MISTRAL_MODEL_CATALOG_URL = "https://api.mistral.ai/model-catalog?surface=vibe-code";
const MISTRAL_MODEL_CATALOG_TIMEOUT_MS = 5_000;
async function readCache(dir: string, name: string): Promise<typeof Cache.Type> {
  try {
    return decodeCache(JSON.parse(await NodeFSP.readFile(NodePath.join(dir, name), "utf8")));
  } catch {
    return {};
  }
}

export interface MistralAccount {
  readonly plan?: string;
  readonly customerId?: string;
  readonly entitled?: boolean;
  readonly principal?: string;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly activeModel?: string;
  readonly auth: ServerProviderAuth;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

function localReasoningCapabilities(
  reasoning: ReadonlyArray<string> | undefined,
): ServerProviderModel["capabilities"] {
  const seen = new Set<string>();
  const options = (reasoning ?? []).flatMap((value) => {
    const raw = value.trim();
    const id = raw === "none" ? "off" : raw;
    if (!id || seen.has(id)) return [];
    seen.add(id);
    return [{ id, label: id[0]!.toUpperCase() + id.slice(1) }];
  });
  return options.length === 0
    ? null
    : createModelCapabilities({
        optionDescriptors: [
          {
            id: "thinking",
            label: "Thinking",
            type: "select",
            options,
            role: "reasoning",
          },
        ],
      });
}

// Vibe can persist its own API key in a mode-0600 .env instead of the OS
// keyring. Never prompt to unlock the keyring or read a shared/symlinked file.
async function readLocalKey(dir: string) {
  const { constants } = NodeFS;
  if (!process.getuid || !constants.O_NOFOLLOW) return undefined;
  const file = await NodeFSP.open(
    NodePath.join(dir, ".env"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (!file) return undefined;
  try {
    const s = await file.stat();
    if (!s.isFile() || s.size > 64 * 1024 || s.uid !== process.getuid() || (s.mode & 0o077) !== 0)
      return undefined;
    return NodeUtil.parseEnv(await file.readFile("utf8")).MISTRAL_API_KEY?.trim();
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

function catalogModels(
  entries: ReadonlyArray<(typeof Models.Type.models)[number]>,
  active: string | undefined,
): ReadonlyArray<ServerProviderModel> {
  return entries
    .filter((m) => m.id.trim())
    .map((m) => ({
      slug: m.id,
      name: m.label.trim() || m.id,
      aliases: m.aliases ?? [],
      isCustom: false,
      isDefault: active ? active === m.id || !!m.aliases?.includes(active) : m.recommended === true,
      capabilities: localReasoningCapabilities(m.parameters?.reasoning),
    }));
}

export interface MistralCatalogRefreshInput {
  readonly apiKey: Redacted.Redacted<string>;
  readonly activeModel?: string | undefined;
  readonly fetch?: typeof fetch;
}

/**
 * Vibe's own catalog request, so the list T3 offers is Mistral's current one and not
 * whatever a session last advertised. Undefined when it cannot be read.
 */
export async function refreshMistralCatalog(
  input: MistralCatalogRefreshInput,
): Promise<ReadonlyArray<ServerProviderModel> | undefined> {
  try {
    const response = await (input.fetch ?? fetch)(MISTRAL_MODEL_CATALOG_URL, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(MISTRAL_MODEL_CATALOG_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${Redacted.value(input.apiKey)}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) return undefined;
    const payload: unknown = await response.json();
    return isCatalog(payload) ? catalogModels(payload.models, input.activeModel) : undefined;
  } catch {
    return undefined;
  }
}

export async function readMistralAccount(env: NodeJS.ProcessEnv): Promise<MistralAccount> {
  const dir = vibeHome(env);
  const [who, modelCache, config] = await Promise.all([
    readCache(dir, "whoami_cache.json"),
    readCache(dir, "model_catalog_cache.json"),
    NodeFSP.readFile(NodePath.join(dir, "config.toml"), "utf8").catch(() => ""),
  ]);
  const key = env.MISTRAL_API_KEY?.trim() || (await readLocalKey(dir));
  // Vibe keys the cache by a truncated SHA-256, not by the credential itself.
  const principal = key
    ? NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 32)
    : Object.keys(who).sort(
        (a, b) =>
          Number(b.startsWith("oidc:")) - Number(a.startsWith("oidc:")) ||
          who[b]!.stored_at_timestamp - who[a]!.stored_at_timestamp,
      )[0];
  const payload = principal ? who[principal]?.payload : undefined;
  const cached = isWhoami(payload) ? payload : undefined;
  const catalog = principal
    ? modelCache[principal]?.payload
    : !key && Object.keys(modelCache).length === 1
      ? Object.values(modelCache)[0]?.payload
      : undefined;
  const active = /^\s*active_model\s*=\s*["']([^"']+)["']/m.exec(config)?.[1];
  const configuredKey = config
    .split(/^\s*\[\[providers\]\]\s*(?:#.*)?$/m)
    .slice(1)
    .some((section) => {
      const provider = section.split(/^\s*\[/m)[0] ?? "";
      const variable = /^\s*api_key_env_var\s*=\s*["']([A-Za-z_]\w*)["']/m.exec(provider)?.[1];
      return (
        /^\s*name\s*=\s*["']mistral["']/m.test(provider) && !!variable && !!env[variable]?.trim()
      );
    });
  return {
    ...(principal ? { principal } : {}),
    ...(cached
      ? {
          plan: cached.plan_name.trim(),
          entitled: cached.has_paid_vibe_entitlement,
          ...(cached.customer_id?.trim() ? { customerId: cached.customer_id.trim() } : {}),
        }
      : {}),
    ...(key ? { apiKey: Redacted.make(key) } : {}),
    auth:
      key || configuredKey
        ? { status: "authenticated", type: "api_key", label: "Mistral API key" }
        : cached
          ? { status: "authenticated", label: cached.plan_name.trim() || "Mistral account" }
          : { status: "unknown" },
    models: isCatalog(catalog) ? catalogModels(catalog.models, active) : [],
    ...(active ? { activeModel: active } : {}),
  };
}
