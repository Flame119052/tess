import { describe, expect, it } from "vite-plus/test";
import { createTessSseParser } from "./sse.ts";

describe("createTessSseParser", () => {
  it("yields each frame's payload as soon as its blank line arrives", () => {
    const parser = createTessSseParser();

    expect(parser.push('data: {"type":"done"}\n')).toEqual([]);
    expect(parser.push("\n")).toEqual(['{"type":"done"}']);
    expect(parser.push('data: {"type":"error"}\n\ndata: {"ty')).toEqual(['{"type":"error"}']);
    expect(parser.push('pe":"done"}\n\n')).toEqual(['{"type":"done"}']);
  });

  it("survives frames split anywhere, including inside a line", () => {
    const parser = createTessSseParser();
    const payload = '{"type":"sentence","index":0,"text":"Hi."}';
    const frames = `data: ${payload}\n\n`;
    const payloads: string[] = [];
    for (const character of frames) {
      payloads.push(...parser.push(character));
    }
    expect(payloads).toEqual([payload]);
  });

  it("skips heartbeat comments and non-data fields", () => {
    const parser = createTessSseParser();
    expect(parser.push(": ping\n\n")).toEqual([]);
    expect(parser.push("event: message\nid: 7\nretry: 100\n\n")).toEqual([]);
    expect(parser.push('data: {"type":"done"}\n\n')).toEqual(['{"type":"done"}']);
  });

  it("joins several data lines of one frame and flushes an unterminated one", () => {
    const parser = createTessSseParser();
    expect(parser.push("data: one\ndata: two\n\n")).toEqual(["one\ntwo"]);
    expect(parser.push('data: {"type":"done"}')).toEqual([]);
    expect(parser.flush()).toEqual(['{"type":"done"}']);
    expect(parser.flush()).toEqual([]);
  });

  it("accepts CRLF frames and drops keep-alive whitespace", () => {
    const parser = createTessSseParser();
    expect(parser.push('data: {"type":"done"}\r\n\r\n')).toEqual(['{"type":"done"}']);
    expect(parser.push("")).toEqual([]);
  });
});
