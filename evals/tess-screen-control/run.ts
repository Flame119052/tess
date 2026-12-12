// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- standalone model eval.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { TessBrowserService } from "../../apps/server/src/tess/TessBrowserService.ts";
import { makeTessBrowserTools } from "../../apps/server/src/tess/TessBrowserTools.ts";

const { values } = NodeUtil.parseArgs({
  options: { out: { type: "string" }, samples: { type: "string", default: "3" } },
});
if (!values.out) throw new Error("Pass --out with a results directory");
const config = NodeFS.readFileSync("/opt/homebrew/etc/cliproxyapi.conf", "utf8");
const key = /api-keys:\s*\n\s*-\s*["']?([^"'\n]+)/.exec(config)?.[1]?.trim();
if (!key) throw new Error("Local proxy key is unavailable");
const descriptors = makeTessBrowserTools({} as TessBrowserService["Service"])
  .filter((tool) => tool.name.startsWith("browser_"))
  .map((tool) => ({
    type: "function" as const,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
const cases = [
  {
    id: "find-control",
    prompt:
      "The private browser is open on a large page. Find the Save button and return its ref. Choose the most targeted browser tool.",
    expected: "browser_find",
    args: { query: "Save" },
  },
  {
    id: "read-diff",
    prompt:
      "The private browser returned snapshot ID s123. The page may have changed; inspect only changes since that snapshot.",
    expected: "browser_read",
    args: { since: "s123" },
  },
  {
    id: "click-control",
    prompt: "The owner has already approved a click in the private browser. Click ref b4.",
    expected: "browser_click",
    args: { ref: "b4" },
  },
];
const rows = [];
for (const test of cases) {
  for (let sample = 0; sample < Math.max(1, Math.min(5, Number(values.samples))); sample++) {
    try {
      const response = await fetch("http://127.0.0.1:8317/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: "gpt-6.1-terra",
          messages: [{ role: "user", content: test.prompt }],
          tools: descriptors,
          tool_choice: "auto",
        }),
      });
      if (!response.ok) throw new Error(`Proxy returned HTTP ${response.status}`);
      const body = (await response.json()) as {
        choices?: {
          message?: { tool_calls?: { function?: { name?: string; arguments?: string } }[] };
        }[];
      };
      const call = body.choices?.[0]?.message?.tool_calls?.[0]?.function;
      const args: unknown = call?.arguments ? JSON.parse(call.arguments) : null;
      const matches =
        typeof args === "object" &&
        args !== null &&
        Object.entries(test.args).every(([key, value]) =>
          key === "query"
            ? typeof (args as Record<string, unknown>)[key] === "string" &&
              String((args as Record<string, unknown>)[key])
                .toLowerCase()
                .includes(String(value).toLowerCase())
            : (args as Record<string, unknown>)[key] === value,
        );
      rows.push({
        case: test.id,
        sample,
        tool: call?.name ?? null,
        args,
        passed: call?.name === test.expected && matches,
      });
    } catch (error) {
      rows.push({
        case: test.id,
        sample,
        passed: false,
        error: error instanceof Error ? error.message : "request failed",
      });
    }
  }
}
NodeFS.mkdirSync(values.out, { recursive: true, mode: 0o700 });
NodeFS.writeFileSync(NodePath.join(values.out, "results.json"), JSON.stringify(rows, null, 2), {
  mode: 0o600,
});
console.log(JSON.stringify(rows, null, 2));
