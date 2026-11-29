import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ZCodeSettings } from "./settings.ts";

const TILE =
  "M260 0H940A260 260 0 0 1 1200 260V940A260 260 0 0 1 940 1200H260A260 260 0 0 1 0 940V260A260 260 0 0 1 260 0Z";
const Z_MARK = "M360 292H842V410L586 792H852V908H348V790L604 408H360V292Z";
const SPARK = "M830 292L966 292L850 478L764 478L830 292Z";

export const zcodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("zcode"),
  label: "ZCode",
  featured: false,
  badgeLabel: "Start Plan",
  modelFamilies: ["GLM-"],
  settingsSchema: ZCodeSettings,
  icon: {
    viewBox: "0 0 1200 1200",
    fill: { light: "#3157FF", dark: "#6382FF" },
    paths: [
      { d: TILE },
      { d: Z_MARK, fill: { light: "#FFFFFF", dark: "#FFFFFF" } },
      { d: SPARK, fill: { light: "#9FE7FF", dark: "#9FE7FF" } },
    ],
  },
});
