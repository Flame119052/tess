import { expect, it } from "vite-plus/test";
import { TessNeverSayFilter } from "./TessNeverSayFilter.ts";

it("suppresses case-insensitive phrases across chunk boundaries without withholding unrelated text", () => {
  const filter = new TessNeverSayFilter(["private topic", "private topic extended"]);
  expect(filter.push("A normal sentence. ")).toBe("A normal sentence. ");
  expect(filter.push("A PRIV")).toBe("A ");
  expect(filter.push("ATE top")).toBe("");
  expect(filter.push("ic extended is hidden.")).toBe("[omitted] is hidden.");
  expect(filter.flush()).toBe("");
});

it("flushes a partial match and treats punctuation literally", () => {
  const filter = new TessNeverSayFilter(["a.b"]);
  expect(filter.push("aXb a.")).toBe("aXb ");
  expect(filter.flush()).toBe("a.");
  expect(filter.push("a.b!")).toBe("[omitted]!");
});
