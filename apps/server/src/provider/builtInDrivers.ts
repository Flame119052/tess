import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
  MiniMaxCodeDriver,
  type MiniMaxCodeDriverEnv,
} from "@t3tools/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CursorDriver, type CursorDriverEnv } from "@t3tools/provider-cursor/server";
import { DevinDriver, type DevinDriverEnv } from "@t3tools/provider-devin/server";
import { FxDriver, type FxDriverEnv } from "@t3tools/provider-fx/server";
import { MistralDriver, type MistralDriverEnv } from "@t3tools/provider-mistral/server";
import {
  NexusDriver,
  OpenCodeDriver,
  OpenDesignDriver,
  type OpenCodeDriverEnv,
} from "@t3tools/provider-opencode/server";
import { MuseDriver, type MuseDriverEnv } from "@t3tools/provider-muse/server";
import { PiDriver, type PiDriverEnv } from "@t3tools/provider-pi/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@t3tools/provider-kiro/server";
import { QoderDriver, type QoderDriverEnv } from "@t3tools/provider-qoder/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CursorDriverEnv
  | DevinDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | MiniMaxCodeDriverEnv
  | QoderDriverEnv
  | MistralDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CursorDriver,
  FxDriver,
  OpenCodeDriver,
  OpenDesignDriver,
  NexusDriver,
  AntigravityDriver,
  KiroDriver,
  QoderDriver,
  MiniMaxCodeDriver,
  PiDriver,
  MuseDriver,
  DevinDriver,
  MistralDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof NexusDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>
  | ProviderUsageReaderEnv<typeof QoderDriver>
  | ProviderUsageReaderEnv<typeof DevinDriver>
  | ProviderUsageReaderEnv<typeof MiniMaxCodeDriver>
  | ProviderUsageReaderEnv<typeof MistralDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  OpenCodeDriver,
  NexusDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
  DevinDriver,
  QoderDriver,
  MistralDriver,
  MiniMaxCodeDriver,
];
