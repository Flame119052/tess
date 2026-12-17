import { assert, describe, it } from "@effect/vitest";
import { makeQoderMeter, qoderUsageReader } from "./history.ts";

const lifetime = {};
const prompt = (credits?: number, sessionId = "private-session") => ({
  lifetime,
  sessionId,
  model: "qwen3.8-max",
  usage: {
    inputTokens: 3,
    outputTokens: 5,
    totalTokens: 8,
    cachedReadTokens: 10,
    cachedWriteTokens: 2,
    thoughtTokens: 2,
  },
  meta: { secret: "excluded", quota: { total_credits: credits } },
});
describe("Qoder usage in Tess", () => {
  it("starts each new runtime at zero even if a session identifier is reused", () => {
    const measure = makeQoderMeter();
    assert.equal(measure(prompt(10), true, 1)?.reportedCredits, 10);
    assert.equal(measure({ ...prompt(3), lifetime: {} }, true, 2)?.reportedCredits, 3);
    assert.equal(measure(prompt(12), true, 3)?.reportedCredits, 2);
  });
  it("measures credit changes, with independent session baselines and exclusive token counts", () => {
    const meter = makeQoderMeter();
    const first = meter(prompt(2), true, 1);
    assert.equal(first?.reportedCredits, 2);
    const second = meter(prompt(5), true, 2);
    assert.equal(second?.reportedCredits, 3);
    assert.equal(meter(prompt(5), true, 3)?.reportedCredits, 0);
    assert.equal(meter(prompt(5, "other"), true, 4)?.reportedCredits, 5);
    const json = JSON.stringify(second);
    assert.notInclude(json, "private-session");
    assert.notInclude(json, "excluded");
    const [record] = qoderUsageReader.format.parseLine(json);
    assert.deepEqual(record?.totals, {
      uncachedInputTokens: 3,
      outputTokens: 5,
      cachedInputTokens: 10,
      cacheCreationTokens: 2,
      reasoningTokens: 2,
    });
    assert.equal(record?.reportedCredits, 3);
    assert.isNull(record?.reportedCostUsd);
    assert.deepEqual(qoderUsageReader.format.parseProjected(JSON.parse(json)), [record]);
  });
  it("doesn't attribute a gap, reset, incomplete history or disabled interval to the next prompt", () => {
    const meter = makeQoderMeter();
    assert.isNull(meter(prompt(1), false, 1));
    assert.isUndefined(meter(prompt(3), true, 2)?.reportedCredits);
    assert.equal(meter(prompt(4), true, 3)?.reportedCredits, 1);
    assert.isUndefined(meter(prompt(), true, 4)?.reportedCredits);
    assert.isUndefined(meter(prompt(8), true, 5)?.reportedCredits);
    assert.isUndefined(meter(prompt(1), true, 6)?.reportedCredits);
    assert.equal(meter(prompt(2), true, 7)?.reportedCredits, 1);
    assert.isUndefined(
      meter(
        { ...prompt(4), meta: { quota: { total_credits: 4, credits_history_incomplete: true } } },
        true,
        8,
      )?.reportedCredits,
    );
    assert.isUndefined(meter(prompt(5), true, 9)?.reportedCredits);
    assert.deepEqual(qoderUsageReader.format.parseLine('{"broken":1}'), []);
  });
});
