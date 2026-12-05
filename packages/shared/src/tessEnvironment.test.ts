import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  legacyT3EnvName,
  readTessEnv,
  tessConfig,
  tessEnvName,
  withTessEnvAliases,
} from "./tessEnvironment.ts";

it.effect("reads aliased variables new-then-old", () =>
  Effect.gen(function* () {
    const cases = [
      "T3CODE_HOME",
      "T3CODE_INSTALL_BIN_DIR",
      "T3CODE_RELEASE_BASE_URL",
      "T3CODE_SELF_UPDATE_COMMAND",
      "T3_BOOT_SERVICE_UNIT",
      "T3CODE_FEATURE_FLAGS",
    ] as const;
    for (const legacy of cases) {
      const tess = tessEnvName(legacy);
      assert.notEqual(tess, legacy);
      assert.equal(legacyT3EnvName(tess), legacy);
      assert.equal(readTessEnv({ [tess]: "new", [legacy]: "old" }, legacy), "new");
      assert.equal(readTessEnv({ [legacy]: "old" }, legacy), "old");
    }
  }),
);

it.effect("uses the new Config name first and validates it when present", () =>
  Effect.gen(function* () {
    const config = tessConfig("T3CODE_PORT", (name) => Config.Port(name));
    const both = yield* config.parse(
      ConfigProvider.fromEnv({ env: { TESS_PORT: "3774", T3CODE_PORT: "3773" } }),
    );
    assert.equal(both, 3774);
    const legacyOnly = yield* config.parse(
      ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } }),
    );
    assert.equal(legacyOnly, 3773);
    const invalid = yield* Effect.exit(
      config.parse(
        ConfigProvider.fromEnv({ env: { TESS_PORT: "not-a-port", T3CODE_PORT: "3773" } }),
      ),
    );
    assert.equal(invalid._tag, "Failure");
  }),
);

it.effect("marshals child environments in both directions", () =>
  Effect.gen(function* () {
    assert.deepEqual(withTessEnvAliases({ TESS_HOME: "/new" }), {
      TESS_HOME: "/new",
      T3CODE_HOME: "/new",
    });
    assert.deepEqual(withTessEnvAliases({ T3CODE_HOME: "/old" }), {
      T3CODE_HOME: "/old",
      TESS_HOME: "/old",
    });
    assert.deepEqual(withTessEnvAliases({ T3_BOOT_SERVICE_UNIT: "t3code.service" }), {
      T3_BOOT_SERVICE_UNIT: "t3code.service",
      TESS_BOOT_SERVICE_UNIT: "t3code.service",
    });
    assert.deepEqual(withTessEnvAliases({ TESS_HOME: "/new", T3CODE_HOME: "/old" }), {
      TESS_HOME: "/new",
      T3CODE_HOME: "/old",
    });
  }),
);
