const MCP_TOOL_ID = /^mcp__(.+?)__(.+)$/;
const IDENTIFIER = /^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+$|^[a-z]+(?:[A-Z][a-z0-9]+)+$/;

function words(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_.:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sentenceCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * A tool id such as `mcp__claude_ai_Notion__notion-search` or `create_issue` as plain words.
 * Text that is already a phrase is returned as it came.
 */
export function humanizeToolIdentifier(value: string): string {
  const trimmed = value.trim();
  const mcp = MCP_TOOL_ID.exec(trimmed);
  if (mcp) {
    const tool = sentenceCase(words(mcp[2]!).toLowerCase());
    const server = sentenceCase(words(mcp[1]!.replace(/^claude_ai_/i, "")).toLowerCase());
    return server && !tool.toLowerCase().includes(server.toLowerCase())
      ? `${tool} · ${server}`
      : tool;
  }
  if (!IDENTIFIER.test(trimmed)) return value;
  return sentenceCase(words(trimmed).toLowerCase());
}
