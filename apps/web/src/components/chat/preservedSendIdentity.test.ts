import { CommandId, EnvironmentId, MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalPreservedSendIdentityJson,
  hashPreservedSendIdentityPayload,
  makePreservedSendIdentityStore,
  preservedSendDraftHash,
  preservedSendIdentityScopeKey,
  preservedSendIdentityStorageKey,
  type PreservedSendIdentityStorage,
} from "./preservedSendIdentity";

function memoryStorage(): {
  readonly storage: PreservedSendIdentityStorage;
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    values,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
  };
}

const environmentId = EnvironmentId.make("environment-one");
const targetKey = "thread-target";
const scope = { environmentId, sessionId: "session-one", targetKey };
const identity = {
  messageId: MessageId.make("message-one"),
  commandId: CommandId.make("command-one"),
  fingerprintHash: "fingerprint",
  draftHash: "draft",
};

function draft(prompt: string) {
  return {
    prompt,
    images: [
      {
        id: "image-one",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 4,
        source: { app: "browser", window: "main" },
      },
    ],
    files: [
      {
        id: "file-one",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 8,
        uploadedAttachmentId: "upload-one",
      },
    ],
    terminalContexts: [{ id: "terminal-one", text: "error" }],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
  };
}

describe("preserved send identity store", () => {
  it("round-trips ids and hashes without writing prompt content", () => {
    const { storage, values } = memoryStorage();
    const store = makePreservedSendIdentityStore(() => storage);

    const written = store.write(scope, identity);
    expect(store.read(scope)).toEqual(written);
    expect(store.readTarget(environmentId, targetKey)).toEqual(written);

    const raw = [...values.values()].join("\n");
    expect(raw).toContain("message-one");
    expect(raw).toContain("command-one");
    expect(raw).not.toContain("secret prompt");
    expect(raw).not.toContain(scope.sessionId);
  });

  it("removes a record when the account session no longer matches", () => {
    const { storage, values } = memoryStorage();
    const store = makePreservedSendIdentityStore(() => storage);
    store.write(scope, identity);

    expect(store.read({ ...scope, sessionId: "session-two" })).toBeNull();
    expect(values.size).toBe(0);
    expect(store.read(scope)).toBeNull();
  });

  it("removes malformed or misfiled stored records", () => {
    const { storage, values } = memoryStorage();
    const store = makePreservedSendIdentityStore(() => storage);
    const key = preservedSendIdentityStorageKey(environmentId, targetKey);
    values.set(key, "{not-json");
    expect(store.readTarget(environmentId, targetKey)).toBeNull();
    expect(values.has(key)).toBe(false);

    values.set(
      key,
      JSON.stringify({
        ...identity,
        scopeKey: preservedSendIdentityScopeKey(scope),
        targetKey: "other-target",
      }),
    );
    expect(store.readTarget(environmentId, targetKey)).toBeNull();
    expect(values.has(key)).toBe(false);
  });

  it("keeps the identity in memory when browser storage refuses writes", () => {
    const refused: PreservedSendIdentityStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    const store = makePreservedSendIdentityStore(() => refused);

    const written = store.write(scope, identity);
    expect(store.read(scope)).toEqual(written);
    store.forget(scope);
    expect(store.read(scope)).toBeNull();
    expect(store.write(scope, identity).messageId).toBe(identity.messageId);
    expect(store.read(scope)?.messageId).toBe(identity.messageId);
  });

  it("scopes storage keys to both environment and target", () => {
    expect(preservedSendIdentityStorageKey("a:b", "c")).not.toBe(
      preservedSendIdentityStorageKey("a", "b:c"),
    );
    expect(preservedSendIdentityScopeKey({ ...scope, sessionId: null })).not.toBe(
      preservedSendIdentityScopeKey(scope),
    );
  });
});

describe("preserved send identity hashes", () => {
  it("hashes draft content independently of object key order", () => {
    const reordered = {
      ...draft("secret prompt"),
      images: [
        {
          ...draft("secret prompt").images[0]!,
          source: { window: "main", app: "browser" },
        },
      ],
    };
    expect(preservedSendDraftHash(reordered)).toBe(preservedSendDraftHash(draft("secret prompt")));
    expect(canonicalPreservedSendIdentityJson({ b: { d: 1, c: 2 }, a: 3 })).toBe(
      '{"a":3,"b":{"c":2,"d":1}}',
    );
  });

  it("changes the draft hash when visible content or context changes", () => {
    const base = preservedSendDraftHash(draft("secret prompt"));
    expect(preservedSendDraftHash(draft("secret prompt edited"))).not.toBe(base);
    expect(
      preservedSendDraftHash({
        ...draft("secret prompt"),
        terminalContexts: [],
      }),
    ).not.toBe(base);
    expect(
      preservedSendDraftHash({
        ...draft("secret prompt"),
        files: [{ ...draft("secret prompt").files[0]!, uploadedAttachmentId: "upload-two" }],
      }),
    ).not.toBe(base);
  });

  it("hashes payloads deterministically in a short non-empty form", () => {
    const first = hashPreservedSendIdentityPayload("value");
    expect(first).toBe(hashPreservedSendIdentityPayload("value"));
    expect(first).not.toBe(hashPreservedSendIdentityPayload("other"));
    expect(first.length).toBeGreaterThan(0);
  });
});
