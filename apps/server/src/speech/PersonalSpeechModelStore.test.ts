// oxlint-disable effecttsgo/node-builtin-import -- Exercises exact host file hashing behavior.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

import { resolvePersonalSpeechModel, sha256File } from "./PersonalSpeechModelStore.ts";

const tempDirs: string[] = [];
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-personal-stt-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const config = (overrides: Partial<Parameters<typeof resolvePersonalSpeechModel>[0]> = {}) => ({
  enabled: true,
  id: "tess-personal",
  label: "Tess personal",
  localPath: "",
  expectedSha256: "",
  fallbackCatalogId: "stock-parakeet",
  ...overrides,
});

it("uses the personal model only when the configured gguf path and SHA-256 match", () => {
  const dir = tempDir();
  const modelPath = NodePath.join(dir, "tess.gguf");
  NodeFS.writeFileSync(modelPath, "personal-model-bytes");
  const sha256 = sha256File(modelPath);

  expect(
    resolvePersonalSpeechModel(config({ localPath: modelPath, expectedSha256: sha256 })),
  ).toEqual({
    activeModelId: "tess-personal",
    source: "personal_local_gguf",
    resolvedPath: modelPath,
    sha256,
    fallbackReason: null,
  });
});

it("falls back to stock when personal selection is disabled", () => {
  expect(resolvePersonalSpeechModel(config({ enabled: false }))).toMatchObject({
    activeModelId: "stock-parakeet",
    source: "catalog_default",
    fallbackReason: "personal_model_disabled",
  });
});

it("falls back with an explicit reason when personal selection has no model path", () => {
  expect(resolvePersonalSpeechModel(config())).toMatchObject({
    activeModelId: "stock-parakeet",
    source: "catalog_default",
    fallbackReason: "personal_model_path_missing",
  });
});

it("falls back with explicit reasons for missing, invalid, empty, and mismatched model files", () => {
  const dir = tempDir();
  const missing = resolvePersonalSpeechModel(
    config({ localPath: NodePath.join(dir, "missing.gguf"), expectedSha256: "0".repeat(64) }),
  );
  expect(missing).toMatchObject({
    activeModelId: "stock-parakeet",
    source: "catalog_default",
    fallbackReason: "personal_model_file_missing",
  });

  const invalidPath = NodePath.join(dir, "model.bin");
  NodeFS.writeFileSync(invalidPath, "bytes");
  expect(
    resolvePersonalSpeechModel(config({ localPath: invalidPath, expectedSha256: "0".repeat(64) }))
      .fallbackReason,
  ).toBe("invalid_extension_expected_gguf");

  const emptyPath = NodePath.join(dir, "empty.gguf");
  NodeFS.writeFileSync(emptyPath, "");
  expect(
    resolvePersonalSpeechModel(config({ localPath: emptyPath, expectedSha256: "0".repeat(64) }))
      .fallbackReason,
  ).toBe("personal_model_file_empty");

  const mismatchPath = NodePath.join(dir, "mismatch.gguf");
  NodeFS.writeFileSync(mismatchPath, "bytes");
  const mismatch = resolvePersonalSpeechModel(
    config({ localPath: mismatchPath, expectedSha256: "0".repeat(64) }),
  );
  expect(mismatch).toMatchObject({
    source: "catalog_default",
    sha256: NodeCrypto.createHash("sha256").update("bytes").digest("hex"),
    fallbackReason: "personal_model_sha256_mismatch",
  });
});
