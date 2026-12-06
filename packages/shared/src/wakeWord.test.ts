import { describe, expect, it } from "vite-plus/test";
import {
  formatTessVoicePrompt,
  learnWakeAliases,
  matchWakeWord,
  scoreWakeSamples,
} from "./wakeWord.ts";

describe("matchWakeWord", () => {
  it("matches leading wake word variants and strips the wake phrase cleanly", () => {
    expect(matchWakeWord("Tess, check my running threads")).toEqual({
      matched: true,
      wakePhrase: "Tess",
      command: "check my running threads",
      isStandalone: false,
    });
    expect(matchWakeWord("Hey Tess! What is the build status?")).toEqual({
      matched: true,
      wakePhrase: "Hey Tess",
      command: "What is the build status?",
      isStandalone: false,
    });
    expect(matchWakeWord("Okay Tessa: summarize the last commit.")).toEqual({
      matched: true,
      wakePhrase: "Okay Tessa",
      command: "summarize the last commit.",
      isStandalone: false,
    });
    expect(matchWakeWord('  "Hey, Tess" — stop the server')).toEqual({
      matched: true,
      wakePhrase: "Hey, Tess",
      command: "stop the server",
      isStandalone: false,
    });
  });

  it("recognizes standalone wake word invocations", () => {
    expect(matchWakeWord("Tess.")).toEqual({
      matched: true,
      wakePhrase: "Tess",
      command: "",
      isStandalone: true,
    });
    expect(matchWakeWord("Hey Tess!")).toEqual({
      matched: true,
      wakePhrase: "Hey Tess",
      command: "",
      isStandalone: true,
    });
  });

  it("rejects common false positives containing similar substrings", () => {
    for (const sample of [
      "Run the unit test suite",
      "Testing microphone input",
      "Let's contest that decision",
      "The latest commit broke CI",
      "Check the protest logs",
      "She is a great hostess",
      "We need to attest the build",
      "Write a stress test for the server",
      "",
      "   ...   ",
    ]) {
      expect(matchWakeWord(sample), sample).toEqual({
        matched: false,
        wakePhrase: "",
        command: "",
        isStandalone: false,
      });
    }
  });

  it("enforces sensitivity tiers properly", () => {
    // Low sensitivity requires greeting or punctuation pause, not bare "Tess <word>".
    expect(matchWakeWord("Tess check the logs", { sensitivity: "low" }).matched).toBe(false);
    expect(matchWakeWord("Hey Tess check the logs", { sensitivity: "low" }).matched).toBe(true);
    expect(matchWakeWord("Tess, check the logs", { sensitivity: "low" }).matched).toBe(true);
    expect(matchWakeWord("Tess", { sensitivity: "low" }).matched).toBe(true);

    // Balanced matches bare leading "Tess <command>" but ignores mid-sentence mentions or ASR "hey test".
    expect(matchWakeWord("Tess check the logs", { sensitivity: "balanced" }).matched).toBe(true);
    expect(matchWakeWord("hey test check the logs", { sensitivity: "balanced" }).matched).toBe(
      false,
    );
    expect(
      matchWakeWord("I was talking to someone and hey Tess check the logs", {
        sensitivity: "balanced",
      }).matched,
    ).toBe(false);

    // High sensitivity tolerates ASR "hey test" and mid-utterance "hey Tess".
    expect(matchWakeWord("Hey test, check the logs", { sensitivity: "high" })).toEqual({
      matched: true,
      wakePhrase: "Hey test",
      command: "check the logs",
      isStandalone: false,
    });
    expect(matchWakeWord("Um, hey Tess check the logs", { sensitivity: "high" })).toEqual({
      matched: true,
      wakePhrase: "hey Tess",
      command: "check the logs",
      isStandalone: false,
    });
  });

  it("formats voice coordinator prompts with and without the system preamble", () => {
    const firstTurn = formatTessVoicePrompt("What threads are active?", {
      includeSystemPreamble: true,
    });
    expect(firstTurn).toContain("[Voice Coordinator Mode: Tess]");
    expect(firstTurn).toContain("t3_thread_list");
    expect(firstTurn).toContain("User voice request: What threads are active?");

    expect(formatTessVoicePrompt("  Check the diff  ")).toBe("Check the diff");
    expect(formatTessVoicePrompt("   ")).toBe("");
  });

  it("accepts learned aliases only when they stand alone, follow a greeting, or a pause", () => {
    const aliases = ["chess", "tez"];
    expect(matchWakeWord("Chess.", { aliases })).toMatchObject({ matched: true, command: "" });
    expect(matchWakeWord("Hey chess open the build", { aliases })).toMatchObject({
      matched: true,
      wakePhrase: "Hey chess",
      command: "open the build",
    });
    expect(matchWakeWord("Tez, check the logs", { aliases })).toMatchObject({
      matched: true,
      command: "check the logs",
    });
    expect(matchWakeWord("Chess is a fun game", { aliases }).matched).toBe(false);
    expect(matchWakeWord("Chessboard.", { aliases }).matched).toBe(false);
    expect(matchWakeWord("Chess.", {}).matched).toBe(false);
  });

  it("learns aliases from what STT heard and skips common words", () => {
    expect(
      learnWakeAliases(["Tess.", "Chess.", "Hey, tez!", "Yes.", "chess", "", "Tessa"], ["test"]),
    ).toEqual(["test", "chess", "tez"]);
  });

  it("scores calibration samples before and after aliases", () => {
    const samples = ["Tess.", "Chess.", "Tez.", "Tess."];
    expect(
      scoreWakeSamples(samples, { sensitivity: "balanced", aliases: ["chess", "tez"] }),
    ).toEqual({ before: 2, after: 4, total: 4 });
  });
});
