import { EnvironmentId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { act, render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function Harness({
  onCite,
  onAskInSideChat,
}: {
  onCite: (
    citations: AssistantCitation[],
    sourceAnchors: AssistantCitationSourceAnchor[],
  ) => boolean;
  onAskInSideChat: (citations: AssistantCitation[]) => boolean;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <>
      <div ref={setViewport} data-assistant-citation-viewport="true">
        <div
          data-assistant-citation-source="message-1"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
        >
          <p>First paragraph text.</p>
        </div>
        <div data-timeline-row-kind="work-toggle">
          <button type="button">Ran 7 commands</button>
        </div>
        <div
          data-assistant-citation-source="message-2"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
        >
          <p>Second paragraph text.</p>
        </div>
      </div>
      <AssistantSelectionToolbar
        viewport={viewport}
        threadRef={threadRef}
        onCite={onCite}
        onAskInSideChat={onAskInSideChat}
      />
    </>
  );
}

async function selectAcrossParagraphs(container: HTMLElement) {
  const paragraphs = [...container.querySelectorAll("p")];
  const first = paragraphs[0]?.firstChild;
  const second = paragraphs[1]?.firstChild;
  if (!first || !second) throw new Error("paragraphs not rendered");
  await act(() => {
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(second, second.textContent?.length ?? 0);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

describe("AssistantSelectionToolbar across a work row", () => {
  it("cites both paragraphs in order, excluding the work row", async () => {
    const onCite = vi.fn<
      (citations: AssistantCitation[], sourceAnchors: AssistantCitationSourceAnchor[]) => boolean
    >(() => true);
    const onAskInSideChat = vi.fn<(citations: AssistantCitation[]) => boolean>(() => true);
    await using screen = await render(
      <Harness onCite={onCite} onAskInSideChat={onAskInSideChat} />,
      { router: false },
    );

    await selectAcrossParagraphs(screen.container);
    await expect
      .element(page.getByRole("button", { name: "Cite selection in composer", exact: true }))
      .toBeVisible();
    await page.getByRole("button", { name: "Cite selection in composer", exact: true }).click();

    expect(onCite).toHaveBeenCalledTimes(1);
    const [citations, sourceAnchors] = onCite.mock.calls[0]!;
    expect(citations.map((citation) => citation.messageId)).toEqual(["message-1", "message-2"]);
    expect(citations.map((citation) => citation.text)).toEqual([
      "First paragraph text.",
      "Second paragraph text.",
    ]);
    expect(sourceAnchors).toHaveLength(2);
    expect(onAskInSideChat).not.toHaveBeenCalled();
  });

  it("asks in a side chat with both paragraphs in order, excluding the work row", async () => {
    const onCite = vi.fn<
      (citations: AssistantCitation[], sourceAnchors: AssistantCitationSourceAnchor[]) => boolean
    >(() => true);
    const onAskInSideChat = vi.fn<(citations: AssistantCitation[]) => boolean>(() => true);
    await using screen = await render(
      <Harness onCite={onCite} onAskInSideChat={onAskInSideChat} />,
      { router: false },
    );

    await selectAcrossParagraphs(screen.container);
    await expect
      .element(page.getByRole("button", { name: "Ask in side chat", exact: true }))
      .toBeVisible();
    await page.getByRole("button", { name: "Ask in side chat", exact: true }).click();

    expect(onAskInSideChat).toHaveBeenCalledTimes(1);
    const [citations] = onAskInSideChat.mock.calls[0]!;
    expect(citations.map((citation) => citation.messageId)).toEqual(["message-1", "message-2"]);
    expect(citations.map((citation) => citation.text).join(" ")).not.toContain("Ran 7 commands");
    expect(onCite).not.toHaveBeenCalled();
  });
});
