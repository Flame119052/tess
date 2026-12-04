import * as Schema from "effect/Schema";

export const TESS_MIND_TERRA_PROVIDER_INSTANCE_ID = "codex";
export const TESS_MIND_TERRA_MODEL = "gpt-6.1-terra";
export const TESS_MIND_SWE_PROVIDER_INSTANCE_ID = "acpRegistry_devin";
export const TESS_MIND_SWE_MODEL = "swe-2-1-medium";

export const TessMindRole = Schema.Literals(["dream", "scout", "researcher", "reviewer", "judge"]);
export type TessMindRole = typeof TessMindRole.Type;

/** `brain` = whatever brain the owner configured; `local` = a loopback model. */
/** `subscription` runs the role on its own provider instance and model, e.g. Codex or Devin ACP. */
export const TessMindRoleBackend = Schema.Literals(["subscription", "brain", "local", "off"]);
export type TessMindRoleBackend = typeof TessMindRoleBackend.Type;

export const TessMindRoleConfig = Schema.Struct({
  role: TessMindRole,
  backend: TessMindRoleBackend,
  /** Loopback OpenAI-compatible endpoint used by `local` and as the fallback for `brain`. */
  localBaseUrl: Schema.String.check(Schema.isMaxLength(300)),
  localModel: Schema.String.check(Schema.isMaxLength(300)),
  providerInstanceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type TessMindRoleConfig = typeof TessMindRoleConfig.Type;

export const TessMindRoles = Schema.Struct({
  roles: Schema.Array(TessMindRoleConfig),
  revision: Schema.Int,
});
export type TessMindRoles = typeof TessMindRoles.Type;

export const TessMindRolesUpdateRequest = Schema.Struct({
  roles: Schema.Array(TessMindRoleConfig),
  expectedRevision: Schema.Int,
});
export type TessMindRolesUpdateRequest = typeof TessMindRolesUpdateRequest.Type;
