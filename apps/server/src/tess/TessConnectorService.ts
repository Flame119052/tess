import {
  TESS_CONNECTOR_CATALOG,
  type TessConnectorAddRequest,
  type TessConnectorAuthorizationState,
  type TessConnectorConfig,
  type TessConnectorSummary,
  isSecretReference,
  type SecretReference,
  type SettingsSecretValue,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ProviderTessMcpServer } from "@t3tools/provider-core/server/tess";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ServerSettings from "../serverSettings.ts";

export class TessConnectorError extends Schema.TaggedError<
  TessConnectorError,
  { readonly brand: unique symbol }
>()("TessConnectorError", {
  code: Schema.Literals([
    "connector_unknown",
    "connector_exists",
    "preset_unknown",
    "invalid_transport",
    "invalid_request",
    "authorization_not_required",
    "credentials_unresolved",
    "settings_failed",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

const connectorError = (code: TessConnectorError["code"], detail: string): TessConnectorError =>
  new TessConnectorError({ code, detail });
const isTessConnectorError = Schema.is(TessConnectorError);

const hasSecret = (value: SettingsSecretValue | undefined): boolean =>
  typeof value === "string" ? value.trim().length > 0 : value !== undefined;

const secretAt = (connector: TessConnectorConfig, key: string): SettingsSecretValue | undefined => {
  if (key === "token") return connector.auth?.type === "bearer" ? connector.auth.token : undefined;
  return connector.env[key] ?? connector.headers[key];
};

const connectorAuthorizationState = (
  connector: TessConnectorConfig,
): TessConnectorAuthorizationState =>
  connector.requiredSecrets.length === 0
    ? "not_required"
    : connector.requiredSecrets.every((key) => hasSecret(secretAt(connector, key)))
      ? "authorized"
      : "required";

const summarizeConnector = (connector: TessConnectorConfig): TessConnectorSummary => ({
  id: connector.id,
  ...(connector.presetId === undefined ? {} : { presetId: connector.presetId }),
  label: connector.label,
  transport: connector.transport,
  enabled: connector.enabled,
  authorization: connectorAuthorizationState(connector),
  capabilities: connector.capabilities,
  toolAllowlist: connector.toolAllowlist,
  requiredSecrets: connector.requiredSecrets,
  ...(connector.command === undefined ? {} : { command: connector.command }),
  args: connector.args,
  env: Object.fromEntries(
    Object.keys(connector.env).map((key) => [key, hasSecret(connector.env[key])]),
  ),
  ...(connector.url === undefined ? {} : { url: connector.url }),
  headers: Object.fromEntries(
    Object.keys(connector.headers).map((key) => [key, hasSecret(connector.headers[key])]),
  ),
  authConfigured: connector.auth?.type === "bearer" && hasSecret(connector.auth.token),
  createdAt: connector.createdAt,
  updatedAt: connector.updatedAt,
});

const uniqueStrings = (values: ReadonlyArray<string>) => [...new Set(values)];

const presetBase = (presetId: string) =>
  TESS_CONNECTOR_CATALOG.find((entry) => entry.presetId === presetId);

const filesystemArgs = (roots: ReadonlyArray<string>) => [
  "-y",
  "@modelcontextprotocol/server-filesystem",
  ...roots,
];

const buildConnector = (
  input: TessConnectorAddRequest,
  existing: ReadonlyArray<TessConnectorConfig>,
  now: string,
): Effect.Effect<TessConnectorConfig, TessConnectorError> => {
  if (input.presetId !== undefined) {
    if (
      input.transport !== undefined ||
      input.command !== undefined ||
      input.args !== undefined ||
      input.env !== undefined ||
      input.url !== undefined ||
      input.headers !== undefined ||
      input.auth !== undefined ||
      input.requiredSecrets !== undefined
    ) {
      return Effect.fail(
        connectorError(
          "invalid_request",
          "A catalog connector cannot also carry custom transport fields.",
        ),
      );
    }
    const preset = presetBase(input.presetId);
    if (preset === undefined) {
      return Effect.fail(
        connectorError("preset_unknown", `Unknown connector preset "${input.presetId}".`),
      );
    }
    const id = input.id ?? preset.presetId;
    if (existing.some((connector) => connector.id === id)) {
      return Effect.fail(connectorError("connector_exists", `Connector "${id}" already exists.`));
    }
    if (preset.presetId === "filesystem") {
      const roots = uniqueStrings(input.filesystemRoots ?? []);
      if (roots.length === 0) {
        return Effect.fail(
          connectorError(
            "invalid_request",
            "The files connector needs at least one filesystem root.",
          ),
        );
      }
      return Effect.succeed({
        id,
        presetId: preset.presetId,
        label: input.label ?? preset.label,
        transport: "stdio",
        enabled: input.enabled ?? true,
        capabilities: input.capabilities ?? [...preset.capabilities],
        toolAllowlist: input.toolAllowlist ?? [],
        requiredSecrets: [],
        command: "npx",
        args: filesystemArgs(roots),
        env: {},
        headers: {},
        auth: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (preset.presetId === "github") {
      return Effect.succeed({
        id,
        presetId: preset.presetId,
        label: input.label ?? preset.label,
        transport: "http",
        enabled: input.enabled ?? true,
        capabilities: input.capabilities ?? [...preset.capabilities],
        toolAllowlist: input.toolAllowlist ?? [],
        requiredSecrets: [...preset.requiredSecrets],
        args: [],
        env: {},
        url: "https://api.githubcopilot.com/mcp/",
        headers: {},
        auth:
          input.secrets?.token === undefined
            ? null
            : { type: "bearer", token: input.secrets.token },
        createdAt: now,
        updatedAt: now,
      });
    }
    return Effect.succeed({
      id,
      presetId: preset.presetId,
      label: input.label ?? preset.label,
      transport: "stdio",
      enabled: input.enabled ?? true,
      capabilities: input.capabilities ?? [...preset.capabilities],
      toolAllowlist: input.toolAllowlist ?? [],
      requiredSecrets: [...preset.requiredSecrets],
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      env:
        input.secrets?.BRAVE_API_KEY === undefined
          ? {}
          : { BRAVE_API_KEY: input.secrets.BRAVE_API_KEY },
      headers: {},
      auth: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (input.transport === undefined || input.id === undefined) {
    return Effect.fail(
      connectorError(
        "invalid_request",
        "A connector needs either a presetId or a custom id plus transport.",
      ),
    );
  }
  if (existing.some((connector) => connector.id === input.id)) {
    return Effect.fail(
      connectorError("connector_exists", `Connector "${input.id}" already exists.`),
    );
  }
  if (input.transport === "stdio") {
    if (input.command === undefined) {
      return Effect.fail(connectorError("invalid_transport", "A stdio connector needs a command."));
    }
    if (input.url !== undefined || input.headers !== undefined || input.auth !== undefined) {
      return Effect.fail(
        connectorError(
          "invalid_transport",
          "A stdio connector cannot carry HTTP transport fields.",
        ),
      );
    }
  }
  if (input.transport === "http") {
    if (input.url === undefined) {
      return Effect.fail(connectorError("invalid_transport", "An HTTP connector needs a URL."));
    }
    if (input.command !== undefined || input.args !== undefined || input.env !== undefined) {
      return Effect.fail(
        connectorError(
          "invalid_transport",
          "An HTTP connector cannot carry stdio transport fields.",
        ),
      );
    }
  }
  return Effect.succeed({
    id: input.id,
    ...(input.presetId === undefined ? {} : { presetId: input.presetId }),
    label: input.label ?? input.id,
    transport: input.transport,
    enabled: input.enabled ?? true,
    capabilities: input.capabilities ?? ["read"],
    toolAllowlist: input.toolAllowlist ?? [],
    requiredSecrets: input.requiredSecrets ?? [],
    ...(input.command === undefined ? {} : { command: input.command }),
    args: input.args ?? [],
    env: input.env ?? {},
    ...(input.url === undefined ? {} : { url: input.url }),
    headers: input.headers ?? {},
    auth: input.auth ?? null,
    createdAt: now,
    updatedAt: now,
  });
};

const applySecrets = (
  connector: TessConnectorConfig,
  secrets: Readonly<Record<string, SettingsSecretValue>>,
): TessConnectorConfig => {
  if (connector.presetId === "github" && secrets.token !== undefined) {
    return { ...connector, auth: { type: "bearer", token: secrets.token } };
  }
  if (connector.transport === "stdio") {
    return { ...connector, env: { ...connector.env, ...secrets } };
  }
  const { token, ...headers } = secrets;
  return {
    ...connector,
    headers: { ...connector.headers, ...headers },
    ...(token === undefined ? {} : { auth: { type: "bearer" as const, token } }),
  };
};

const secretReferencesIn = (
  value: SettingsSecretValue | undefined,
): ReadonlyArray<SecretReference> =>
  value !== undefined && isSecretReference(value) ? [value] : [];

export class TessConnectorService extends Context.Service<
  TessConnectorService,
  {
    readonly list: Effect.Effect<ReadonlyArray<TessConnectorSummary>, TessConnectorError>;
    readonly catalog: Effect.Effect<typeof TESS_CONNECTOR_CATALOG>;
    readonly add: (
      input: TessConnectorAddRequest,
    ) => Effect.Effect<TessConnectorSummary, TessConnectorError>;
    readonly authorize: (
      id: string,
      secrets: Readonly<Record<string, SettingsSecretValue>>,
    ) => Effect.Effect<TessConnectorSummary, TessConnectorError>;
    readonly updateScope: (input: {
      readonly id: string;
      readonly capabilities: TessConnectorConfig["capabilities"];
      readonly toolAllowlist: ReadonlyArray<string>;
      readonly filesystemRoots?: ReadonlyArray<string>;
    }) => Effect.Effect<TessConnectorSummary, TessConnectorError>;
    readonly setEnabled: (
      id: string,
      enabled: boolean,
    ) => Effect.Effect<TessConnectorSummary, TessConnectorError>;
    readonly remove: (id: string) => Effect.Effect<TessConnectorSummary, TessConnectorError>;
    readonly exportMcpServers: Effect.Effect<
      ReadonlyArray<ProviderTessMcpServer>,
      TessConnectorError
    >;
    readonly events: Stream.Stream<import("@t3tools/contracts").TessConnectorEvent>;
  }
>()("t3/tess/TessConnectorService") {}

const make = Effect.fn("TessConnectorService.make")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* Effect.serviceOption(SecretResolver);
  const pubsub = yield* PubSub.unbounded<import("@t3tools/contracts").TessConnectorEvent>();

  const current = settings.getSettings.pipe(
    Effect.map((value) => value.tessConnectors),
    Effect.mapError((error: ServerSettingsError) =>
      connectorError("settings_failed", error.message || "Could not read Tess connectors."),
    ),
  );
  const summaries = Effect.map(current, (connectors) => connectors.map(summarizeConnector));
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const persist = (connectors: ReadonlyArray<TessConnectorConfig>) =>
    settings.updateSettings({ tessConnectors: [...connectors] }).pipe(
      Effect.mapError((error: ServerSettingsError) =>
        connectorError("settings_failed", error.message || "Could not save Tess connectors."),
      ),
      Effect.asVoid,
    );

  const mutate = Effect.fn("TessConnectorService.mutate")(function* (
    id: string,
    missingDetail: string,
    update: (
      connector: TessConnectorConfig,
      now: string,
    ) => Effect.Effect<TessConnectorConfig, TessConnectorError>,
  ) {
    const connectors = yield* current;
    const index = connectors.findIndex((connector) => connector.id === id);
    if (index < 0) return yield* connectorError("connector_unknown", missingDetail);
    const now = yield* nowIso;
    const next = yield* update(connectors[index]!, now);
    const nextConnectors = connectors.map((connector, connectorIndex) =>
      connectorIndex === index ? next : connector,
    );
    yield* persist(nextConnectors);
    const summary = summarizeConnector(next);
    yield* PubSub.publish(pubsub, { type: "connector_updated", connector: summary });
    return summary;
  });

  const resolveValues = Effect.fn("TessConnectorService.resolveValues")(function* (
    values: ReadonlyArray<SettingsSecretValue>,
  ) {
    const references = values.flatMap(secretReferencesIn);
    if (references.length > 0 && secretResolver._tag === "None") {
      return yield* connectorError(
        "credentials_unresolved",
        "A connector credential names a secret provider that is not available.",
      );
    }
    let resolvedReferences: ReadonlyArray<string | undefined> = [];
    if (references.length > 0 && Option.isSome(secretResolver)) {
      resolvedReferences = yield* secretResolver.value.read(references);
    }
    const byKey = new Map(
      references.map((reference, index) => [
        `${reference.provider}\u0000${reference.reference}`,
        resolvedReferences[index],
      ]),
    );
    const resolved = values.map((value) => {
      if (typeof value === "string") return value;
      return byKey.get(`${value.provider}\u0000${value.reference}`);
    });
    const missing = values.some(
      (value, index) =>
        isSecretReference(value) &&
        (resolved[index] === undefined || resolved[index]?.trim() === ""),
    );
    if (missing) {
      return yield* connectorError(
        "credentials_unresolved",
        "A connector credential could not be read from its secret provider.",
      );
    }
    return resolved;
  });

  const exportMcpServers = Effect.gen(function* () {
    const connectors = (yield* current).filter(
      (connector) => connector.enabled && connectorAuthorizationState(connector) !== "required",
    );
    const exported: Array<ProviderTessMcpServer> = [];
    for (const connector of connectors) {
      const values = [
        ...Object.values(connector.env),
        ...Object.values(connector.headers),
        ...(connector.auth?.type === "bearer" ? [connector.auth.token] : []),
      ];
      const resolved = yield* resolveValues(values);
      let cursor = 0;
      const take = () => resolved[cursor++];
      const env = Object.fromEntries(
        Object.keys(connector.env).flatMap((key) => {
          const value = take();
          return value === undefined ? [] : [[key, value]];
        }),
      );
      const headers = Object.fromEntries(
        Object.keys(connector.headers).flatMap((key) => {
          const value = take();
          return value === undefined ? [] : [[key, value]];
        }),
      );
      if (connector.auth?.type === "bearer") {
        const token = take();
        if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      }
      if (connector.transport === "stdio") {
        if (connector.command === undefined) continue;
        exported.push({
          name: connector.id,
          transport: "stdio",
          command: connector.command,
          args: connector.args,
          env,
          enabledTools: connector.toolAllowlist,
        });
      } else if (connector.url !== undefined) {
        exported.push({
          name: connector.id,
          transport: "http",
          url: connector.url,
          headers,
          enabledTools: connector.toolAllowlist,
        });
      }
    }
    return exported;
  }).pipe(
    Effect.withSpan("TessConnectorService.exportMcpServers"),
    Effect.mapError((error) =>
      isTessConnectorError(error)
        ? error
        : connectorError("credentials_unresolved", "A connector credential could not be read."),
    ),
  );

  return {
    list: summaries,
    catalog: Effect.succeed(TESS_CONNECTOR_CATALOG),
    add: Effect.fn("TessConnectorService.add")(function* (input) {
      const connectors = yield* current;
      const now = yield* nowIso;
      const connector = yield* buildConnector(input, connectors, now);
      yield* persist([...connectors, connector]);
      const summary = summarizeConnector(connector);
      yield* PubSub.publish(pubsub, { type: "connector_added", connector: summary });
      return summary;
    }),
    authorize: Effect.fn("TessConnectorService.authorize")(function* (id, secrets) {
      const connectors = yield* current;
      const existing = connectors.find((connector) => connector.id === id);
      if (existing !== undefined && existing.requiredSecrets.length === 0) {
        return yield* connectorError(
          "authorization_not_required",
          `Connector "${id}" does not need credentials.`,
        );
      }
      if (existing !== undefined) {
        const unknownKeys = Object.keys(secrets).filter(
          (key) => !existing.requiredSecrets.includes(key),
        );
        if (Object.keys(secrets).length === 0 || unknownKeys.length > 0) {
          return yield* connectorError(
            "invalid_request",
            unknownKeys.length > 0
              ? `Connector "${id}" does not declare credential key "${unknownKeys[0]}".`
              : `Connector "${id}" needs at least one credential value.`,
          );
        }
      }
      return yield* mutate(id, `Connector "${id}" does not exist.`, (connector, now) =>
        Effect.succeed({ ...applySecrets(connector, secrets), updatedAt: now }),
      );
    }),
    updateScope: Effect.fn("TessConnectorService.updateScope")(function* (input) {
      return yield* mutate(
        input.id,
        `Connector "${input.id}" does not exist.`,
        (connector, now) => {
          const roots = input.filesystemRoots;
          if (
            connector.presetId === "filesystem" &&
            roots !== undefined &&
            uniqueStrings(roots).length === 0
          ) {
            return Effect.fail(
              connectorError(
                "invalid_request",
                "The files connector needs at least one filesystem root.",
              ),
            );
          }
          return Effect.succeed({
            ...connector,
            capabilities: [...input.capabilities],
            toolAllowlist: [...input.toolAllowlist],
            ...(connector.presetId === "filesystem" && roots !== undefined
              ? { args: filesystemArgs(uniqueStrings(roots)) }
              : {}),
            updatedAt: now,
          });
        },
      );
    }),
    setEnabled: Effect.fn("TessConnectorService.setEnabled")(function* (id, enabled) {
      return yield* mutate(id, `Connector "${id}" does not exist.`, (connector, now) =>
        Effect.succeed({ ...connector, enabled, updatedAt: now }),
      );
    }),
    remove: Effect.fn("TessConnectorService.remove")(function* (id) {
      const connectors = yield* current;
      const existing = connectors.find((connector) => connector.id === id);
      if (existing === undefined) {
        return yield* connectorError("connector_unknown", `Connector "${id}" does not exist.`);
      }
      yield* persist(connectors.filter((connector) => connector.id !== id));
      yield* PubSub.publish(pubsub, {
        type: "connector_removed",
        id: existing.id,
        label: existing.label,
      });
      return summarizeConnector(existing);
    }),
    exportMcpServers,
    events: Stream.fromPubSub(pubsub),
  };
});

export const layer = Layer.effect(TessConnectorService, make());

export const layerTest = (connectors: ReadonlyArray<TessConnectorConfig> = []) =>
  layer.pipe(Layer.provide(ServerSettings.layerTest({ tessConnectors: [...connectors] })));
