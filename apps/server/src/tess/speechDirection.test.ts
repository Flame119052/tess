import { describe, expect, it } from "vite-plus/test";
import { TessSpeechDirectionExtractor } from "./speechDirection.ts";

describe("TessSpeechDirectionExtractor", () => {
  it("extracts a split leading direction without exposing it as speech", () => {
    const extractor = new TessSpeechDirectionExtractor();
    expect(extractor.push("<speak-dir").visibleText).toBe("");
    expect(extractor.push("ection>tired but warm").visibleText).toBe("");
    const out = extractor.push(", let it sit</speak-direction>Okay. I'm here.");
    expect(out.direction).toBe("tired but warm, let it sit");
    expect(out.visibleText).toBe("Okay. I'm here.");
  });

  it("passes ordinary speech through immediately", () => {
    const extractor = new TessSpeechDirectionExtractor();
    expect(extractor.push("Okay. I'm here.").visibleText).toBe("Okay. I'm here.");
  });

  it("flushes malformed control text instead of hiding it forever", () => {
    const extractor = new TessSpeechDirectionExtractor();
    expect(extractor.push("<speak-direction>broken").visibleText).toBe("");
    expect(extractor.flush().visibleText).toBe("<speak-direction>broken");
  });
});
