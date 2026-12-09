import { describe, expect, it } from "vite-plus/test";

import { humanizeToolIdentifier } from "./toolDisplayName";

describe("humanizeToolIdentifier", () => {
  it("turns an MCP tool id into the tool name and its app", () => {
    expect(humanizeToolIdentifier("mcp__claude_ai_Notion__notion-search")).toBe("Notion search");
    expect(humanizeToolIdentifier("mcp__github__create_issue")).toBe("Create issue · Github");
  });

  it("turns snake_case, kebab-case and camelCase ids into words", () => {
    expect(humanizeToolIdentifier("create_issue")).toBe("Create issue");
    expect(humanizeToolIdentifier("list-pull-requests")).toBe("List pull requests");
    expect(humanizeToolIdentifier("listFiles")).toBe("List files");
  });

  it("leaves phrases, file names and single words alone", () => {
    expect(humanizeToolIdentifier("Searched the web")).toBe("Searched the web");
    expect(humanizeToolIdentifier("package.json")).toBe("package.json");
    expect(humanizeToolIdentifier("Tool")).toBe("Tool");
  });
});
