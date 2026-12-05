import * as Config from "effect/Config";
import * as Option from "effect/Option";

/** The fork's variables read `TESS_*` first and keep `T3CODE_*` as the permanent fallback. */
export const tessEnvName = (legacyName: string): string =>
  legacyName === "T3_BOOT_SERVICE_UNIT"
    ? "TESS_BOOT_SERVICE_UNIT"
    : legacyName.startsWith("T3CODE_")
      ? `TESS_${legacyName.slice("T3CODE_".length)}`
      : legacyName;

export const legacyT3EnvName = (tessName: string): string =>
  tessName === "TESS_BOOT_SERVICE_UNIT"
    ? "T3_BOOT_SERVICE_UNIT"
    : tessName.startsWith("TESS_")
      ? `T3CODE_${tessName.slice("TESS_".length)}`
      : tessName;

export const readTessEnv = (
  env: Readonly<Record<string, string | undefined>>,
  legacyName: string,
): string | undefined => env[tessEnvName(legacyName)] ?? env[legacyName];

/**
 * `Config.option` is absence-only in Effect: a present but invalid new value
 * still fails validation instead of silently falling back to the old name.
 */
export const tessConfig = <A>(
  legacyName: string,
  make: (name: string) => Config.Config<A>,
): Config.Config<A> => {
  const renamed = tessEnvName(legacyName);
  if (renamed === legacyName) return make(legacyName);
  return Config.option(make(renamed)).pipe(
    Config.flatMap(
      Option.match({
        onNone: () => make(legacyName),
        onSome: Config.succeed<A>,
      }),
    ),
  );
};

/** Child processes receive both spellings, whichever spelling their parent used. */
export const withTessEnvAliases = <Env extends Readonly<Record<string, string | undefined>>>(
  env: Env,
): Record<string, string | undefined> => {
  const copy: Record<string, string | undefined> = { ...env };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name === "T3_BOOT_SERVICE_UNIT" || name.startsWith("T3CODE_")) {
      copy[tessEnvName(name)] ??= value;
    }
    if (name === "TESS_BOOT_SERVICE_UNIT" || name.startsWith("TESS_")) {
      copy[legacyT3EnvName(name)] ??= value;
    }
  }
  return copy;
};
