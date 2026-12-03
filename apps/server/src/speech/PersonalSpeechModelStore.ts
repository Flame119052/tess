// @effect-diagnostics nodeBuiltinImport:off - Sync file hashing keeps model resolution cacheable inside the speech service.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface PersonalSpeechModelConfig {
  readonly enabled: boolean;
  readonly id: string;
  readonly label: string;
  readonly localPath: string;
  readonly expectedSha256: string;
  readonly fallbackCatalogId: string;
  readonly trainedRunId?: string;
  readonly reportedWer?: number;
}

export interface ResolvedSpeechModel {
  readonly activeModelId: string;
  readonly source: "personal_local_gguf" | "catalog_default";
  readonly resolvedPath: string | null;
  readonly sha256: string | null;
  readonly fallbackReason: string | null;
}

export function sha256File(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = NodeFS.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Resolves a personal fine-tuned GGUF speech model on the host (Issue #8).
 * Verifies existence, `.gguf` extension, non-empty size, and exact SHA-256 digest;
 * falls back cleanly to the shipped catalog default on any mismatch or missing file.
 */
export function resolvePersonalSpeechModel(
  config: PersonalSpeechModelConfig | null | undefined,
): ResolvedSpeechModel {
  if (!config || !config.enabled) {
    return {
      activeModelId: config?.fallbackCatalogId ?? "handy-computer/parakeet-unified-en-0.6b-gguf",
      source: "catalog_default",
      resolvedPath: null,
      sha256: null,
      fallbackReason: config ? "personal_model_disabled" : null,
    };
  }

  const normalizedPath = NodePath.resolve(config.localPath);
  if (!normalizedPath.toLowerCase().endsWith(".gguf")) {
    return {
      activeModelId: config.fallbackCatalogId,
      source: "catalog_default",
      resolvedPath: null,
      sha256: null,
      fallbackReason: "invalid_extension_expected_gguf",
    };
  }

  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(normalizedPath);
  } catch {
    return {
      activeModelId: config.fallbackCatalogId,
      source: "catalog_default",
      resolvedPath: null,
      sha256: null,
      fallbackReason: "personal_model_file_missing",
    };
  }

  if (!stat.isFile() || stat.size === 0) {
    return {
      activeModelId: config.fallbackCatalogId,
      source: "catalog_default",
      resolvedPath: null,
      sha256: null,
      fallbackReason: "personal_model_file_empty",
    };
  }

  const actualSha = sha256File(normalizedPath);
  if (actualSha.toLowerCase() !== config.expectedSha256.trim().toLowerCase()) {
    return {
      activeModelId: config.fallbackCatalogId,
      source: "catalog_default",
      resolvedPath: null,
      sha256: actualSha,
      fallbackReason: "personal_model_sha256_mismatch",
    };
  }

  return {
    activeModelId: config.id,
    source: "personal_local_gguf",
    resolvedPath: normalizedPath,
    sha256: actualSha,
    fallbackReason: null,
  };
}
