import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const PersistedPreservedSendIdentity = Schema.fromJsonString(
  Schema.Struct({
    messageId: MessageId,
    commandId: CommandId,
    fingerprintHash: Schema.String,
    draftHash: Schema.String,
    scopeKey: Schema.String,
    targetKey: Schema.String,
  }),
);
export type PersistedPreservedSendIdentity = typeof PersistedPreservedSendIdentity.Type;
const decode = Schema.decodeOption(PersistedPreservedSendIdentity);
const encode = Schema.encodeSync(PersistedPreservedSendIdentity);

/** Synchronous key-value storage that outlives a reload; any call may throw. */
export interface PreservedSendIdentityStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

export interface PreservedSendIdentityScope {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string | null;
  readonly targetKey: string;
}

export interface PreservedSendIdentityInput {
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly fingerprintHash: string;
  readonly draftHash: string;
}

export type PreservedSendIdentity = PreservedSendIdentityInput &
  Pick<PersistedPreservedSendIdentity, "scopeKey" | "targetKey">;

const STORAGE_KEY_PREFIX = "tess:send-identity:v1";

export function preservedSendIdentityStorageKey(environmentId: string, targetKey: string): string {
  return `${STORAGE_KEY_PREFIX}:${encodeURIComponent(environmentId)}:${encodeURIComponent(targetKey)}`;
}

export function preservedSendIdentityScopeKey(scope: PreservedSendIdentityScope): string {
  return hashPreservedSendIdentityPayload(
    JSON.stringify([scope.environmentId, scope.sessionId, scope.targetKey]),
  );
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      sorted[key] = canonicalValue(entry);
    }
    return sorted;
  }
  return value;
}

/** Key-order-independent JSON for stable hashes across storage hydration. */
export function canonicalPreservedSendIdentityJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** Synchronous non-sensitive hash; crypto.subtle is unavailable on plain-http remote origins. */
export function hashPreservedSendIdentityPayload(value: string): string {
  let first = 0xdeadbeef;
  let second = 0x41c6ce57;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 2654435761);
    second = Math.imul(second ^ code, 1597334677);
  }
  first = Math.imul(first ^ (first >>> 16), 2246822507);
  first ^= Math.imul(second ^ (second >>> 13), 3266489909);
  second = Math.imul(second ^ (second >>> 16), 2246822507);
  second ^= Math.imul(first ^ (first >>> 13), 3266489909);
  return `${(second >>> 0).toString(16)}:${(first >>> 0).toString(16)}`;
}

export interface PreservedSendDraftFingerprintInput {
  readonly prompt: string;
  readonly images: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly source?: unknown;
  }>;
  readonly files: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly source?: unknown;
    readonly uploadedAttachmentId?: string;
  }>;
  readonly terminalContexts: ReadonlyArray<unknown>;
  readonly previewAnnotations: ReadonlyArray<unknown>;
  readonly reviewComments: ReadonlyArray<unknown>;
  readonly threadContexts: ReadonlyArray<unknown>;
  readonly environmentContexts: ReadonlyArray<unknown>;
  readonly replyTo: unknown;
}

/** A stable, non-sensitive hash of the draft's user content, used to validate a restored draft. */
export function preservedSendDraftHash(draft: PreservedSendDraftFingerprintInput | null): string {
  if (draft === null) return hashPreservedSendIdentityPayload("null");
  return hashPreservedSendIdentityPayload(
    canonicalPreservedSendIdentityJson({
      prompt: draft.prompt,
      images: draft.images.map((image) => ({
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        source: image.source ?? null,
      })),
      files: draft.files.map((file) => ({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        source: file.source ?? null,
        uploadedAttachmentId: file.uploadedAttachmentId ?? null,
      })),
      terminalContexts: draft.terminalContexts,
      previewAnnotations: draft.previewAnnotations,
      reviewComments: draft.reviewComments,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
      replyTo: draft.replyTo,
    }),
  );
}

/**
 * The send identity a retry may still replay, scoped to one environment, account session and
 * composer target. Only the idempotency ids and payload hashes are stored; prompt content never is.
 */
export function makePreservedSendIdentityStore(storage: () => PreservedSendIdentityStorage) {
  // Only writes the storage refused live here, so a reload always reads what the browser kept.
  const fallback = new Map<string, PersistedPreservedSendIdentity>();
  const blocked = new Set<string>();

  const safeStorage = () => {
    try {
      return storage();
    } catch {
      return null;
    }
  };

  const remove = (key: string) => {
    fallback.delete(key);
    const target = safeStorage();
    if (target !== null) {
      try {
        target.removeItem(key);
        blocked.delete(key);
        return;
      } catch {
        // The in-memory tombstone hides a key the browser refused to remove.
      }
    }
    blocked.add(key);
  };

  const readTarget = (environmentId: EnvironmentId, targetKey: string) => {
    const key = preservedSendIdentityStorageKey(environmentId, targetKey);
    if (blocked.has(key)) return null;
    const local = fallback.get(key);
    if (local !== undefined) return local.targetKey === targetKey ? local : null;
    const target = safeStorage();
    if (target === null) return null;
    let stored: string | null;
    try {
      stored = target.getItem(key);
    } catch {
      return null;
    }
    if (stored === null) return null;
    const decoded = Option.getOrNull(decode(stored));
    if (decoded === null || decoded.targetKey !== targetKey) {
      remove(key);
      return null;
    }
    return decoded;
  };

  const read = (scope: PreservedSendIdentityScope): PersistedPreservedSendIdentity | null => {
    const record = readTarget(scope.environmentId, scope.targetKey);
    if (record === null) return null;
    if (record.scopeKey !== preservedSendIdentityScopeKey(scope)) {
      remove(preservedSendIdentityStorageKey(scope.environmentId, scope.targetKey));
      return null;
    }
    return record;
  };

  const write = (
    scope: PreservedSendIdentityScope,
    identity: PreservedSendIdentityInput,
  ): PersistedPreservedSendIdentity => {
    const key = preservedSendIdentityStorageKey(scope.environmentId, scope.targetKey);
    const record: PersistedPreservedSendIdentity = {
      ...identity,
      scopeKey: preservedSendIdentityScopeKey(scope),
      targetKey: scope.targetKey,
    };
    blocked.delete(key);
    const target = safeStorage();
    if (target !== null) {
      try {
        target.setItem(key, encode(record));
        fallback.delete(key);
        return record;
      } catch {
        // Keep the identity in memory so retries in this tab stay idempotent.
      }
    }
    fallback.set(key, record);
    return record;
  };

  const forget = (scope: Pick<PreservedSendIdentityScope, "environmentId" | "targetKey">) => {
    remove(preservedSendIdentityStorageKey(scope.environmentId, scope.targetKey));
  };

  return { read, readTarget, write, forget };
}
