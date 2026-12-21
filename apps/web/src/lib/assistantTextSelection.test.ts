import { describe, expect, it } from "vite-plus/test";
import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatAssistantCitationHref,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";

import {
  type AssistantTextSelector,
  captureAssistantTextSelection,
  captureAssistantTextSelections,
  createAssistantTextSelector,
  findAssistantCitationText,
} from "./assistantTextSelection";

function selector(
  text: string,
  overrides: Partial<Omit<AssistantTextSelector, "text">> = {},
): AssistantTextSelector {
  return {
    text,
    start: 0,
    end: text.replace(/\s+/g, " ").length,
    prefix: "",
    suffix: "",
    ...overrides,
  };
}

function roundTripSelector(selector: AssistantTextSelector) {
  return parseAssistantCitationHref(
    formatAssistantCitationHref({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("assistant"),
      ...selector,
    }),
  );
}

class SelectionNode {
  parentElement: SelectionNode | null = null;
  childNodes: SelectionNode[] = [];

  constructor(
    readonly tagName: string,
    readonly data = "",
    readonly attributes: Record<string, string> = {},
  ) {}

  get nodeType() {
    return this.tagName === "#text" ? 3 : 1;
  }
  get ownerDocument() {
    // `user-select: none` inherits, like Chromium's computed style.
    const getComputedStyle = (element: SelectionNode) => ({
      userSelect: element.closest("[data-select-none]") ? "none" : "auto",
    });
    return { defaultView: { getComputedStyle } };
  }
  get length() {
    return this.data.length;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  get dataset(): Record<string, string> {
    const dataset: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.attributes)) {
      if (!name.startsWith("data-")) continue;
      const key = name
        .slice("data-".length)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      dataset[key] = value!;
    }
    return dataset;
  }
  get firstChild(): SelectionNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): SelectionNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get previousSibling(): SelectionNode | null {
    const siblings = this.parentElement?.childNodes;
    return siblings?.[siblings.indexOf(this) - 1] ?? null;
  }
  get nextSibling(): SelectionNode | null {
    const siblings = this.parentElement?.childNodes;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  append(...children: SelectionNode[]) {
    for (const child of children) child.parentElement = this;
    this.childNodes.push(...children);
    return this;
  }
  contains(node: SelectionNode): boolean {
    return node === this || this.childNodes.some((child) => child.contains(node));
  }
  matches(selector: string) {
    return selector.split(", ").some((part) => {
      if (part.startsWith(".")) return this.attributes.class?.split(" ").includes(part.slice(1));
      if (!part.startsWith("[")) return part === this.tagName.toLowerCase();
      const [attribute, value] = part.slice(1, -1).split("=");
      return (
        Object.hasOwn(this.attributes, attribute!) &&
        (value === undefined || this.attributes[attribute!] === value)
      );
    });
  }
  closest(selector: string): SelectionNode | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
}

function textNode(text: string) {
  return new SelectionNode("#text", text);
}

function assistantSource(...children: SelectionNode[]) {
  return new SelectionNode("DIV", "", { "data-assistant-citation-source": "assistant" }).append(
    ...children,
  );
}

function assistantSourceFor(
  messageId: string,
  attributes: Record<string, string>,
  ...children: SelectionNode[]
) {
  return new SelectionNode("DIV", "", {
    "data-assistant-citation-source": messageId,
    ...attributes,
  }).append(...children);
}

function workRow(label = "Ran 7 commands") {
  return new SelectionNode("DIV", "", { "data-timeline-row-kind": "work-toggle" }).append(
    new SelectionNode("BUTTON").append(textNode(label)),
  );
}

function nativeSelection(
  start: [SelectionNode, number],
  end: [SelectionNode, number],
  backwards = false,
) {
  let root = start[0];
  while (root.parentElement !== null) root = root.parentElement;
  const positions = new Map<SelectionNode, number[]>();
  let position = 0;
  const index = (node: SelectionNode) => {
    const offsets = [position++];
    positions.set(node, offsets);
    if (node.nodeType === 3) {
      for (let offset = 0; offset < node.length; offset++) offsets.push(position++);
    } else {
      for (const child of node.childNodes) {
        index(child);
        offsets.push(position++);
      }
    }
  };
  index(root);
  const at = (node: SelectionNode, offset: number) => positions.get(node)![offset]!;

  class SelectionRange {
    constructor(
      public startContainer: SelectionNode,
      public startOffset: number,
      public endContainer: SelectionNode,
      public endOffset: number,
    ) {}
    get collapsed() {
      return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
    }
    get commonAncestorContainer() {
      let ancestor = this.startContainer;
      while (!ancestor.contains(this.endContainer)) ancestor = ancestor.parentElement!;
      return ancestor;
    }
    cloneRange() {
      return new SelectionRange(
        this.startContainer,
        this.startOffset,
        this.endContainer,
        this.endOffset,
      );
    }
    setStart(node: SelectionNode, offset: number) {
      this.startContainer = node;
      this.startOffset = offset;
    }
    setEnd(node: SelectionNode, offset: number) {
      this.endContainer = node;
      this.endOffset = offset;
    }
    intersectsNode(node: SelectionNode) {
      const parent = node.parentElement;
      if (parent === null) return true;
      const offset = parent.childNodes.indexOf(node);
      return (
        at(parent, offset) < at(this.endContainer, this.endOffset) &&
        at(parent, offset + 1) > at(this.startContainer, this.startOffset)
      );
    }
  }

  const range = new SelectionRange(...start, ...end);
  const anchor = backwards ? end : start;
  const focus = backwards ? start : end;
  return {
    isCollapsed: range.collapsed,
    rangeCount: 1,
    anchorNode: anchor[0],
    anchorOffset: anchor[1],
    focusNode: focus[0],
    focusOffset: focus[1],
    getRangeAt: () => range,
  } as unknown as Selection;
}

function capture(viewport: SelectionNode, selection: Selection) {
  return captureAssistantTextSelection(viewport as unknown as HTMLElement, selection);
}

function captureAll(viewport: SelectionNode, selection: Selection) {
  return captureAssistantTextSelections(viewport as unknown as HTMLElement, selection);
}

describe("captureAssistantTextSelection", () => {
  it.each([
    { boundary: "next text", backwards: false },
    { boundary: "parent", backwards: false },
  ])(
    "captures a paragraph ending at $boundary, backwards=$backwards",
    ({ boundary, backwards }) => {
      const quote = textNode("A paragraph 😀 cafe\u0301.");
      const source = assistantSource(new SelectionNode("P").append(quote));
      const nextText = textNode("Another response.");
      const nextBlock = assistantSource(new SelectionNode("P").append(nextText));
      const viewport = new SelectionNode("MAIN").append(source, nextBlock);
      const end: [SelectionNode, number] =
        boundary === "next text"
          ? [nextText, 0]
          : boundary === "next block"
            ? [nextBlock, 0]
            : [viewport, 1];
      const selection = nativeSelection([quote, 0], end, backwards);
      const captured = capture(viewport, selection);

      expect(captured?.source).toBe(source);
      expect(captured?.selector).toEqual(selector(quote.data));
      expect(captured?.range.endContainer).toBe(quote);
      expect(captured?.range.endOffset).toBe(quote.length);
      expect(selection.getRangeAt(0).endContainer).toBe(end[0]);
      expect(selection.getRangeAt(0).endOffset).toBe(end[1]);
    },
  );

  it.each([false])("rejects actual overlap with another response, backwards=%s", (backwards) => {
    const first = textNode("Repeated quote.");
    const second = textNode(first.data);
    const viewport = new SelectionNode("MAIN").append(
      assistantSource(first),
      assistantSource(second),
    );
    expect(capture(viewport, nativeSelection([first, 0], [second, 1], backwards))).toBeNull();
  });

  it("accepts a control endpoint only when none of its text is selected", () => {
    const quote = textNode("A paragraph.");
    const control = textNode("Copy");
    const source = assistantSource(
      new SelectionNode("P").append(quote),
      new SelectionNode("BUTTON").append(control),
    );
    expect(capture(source, nativeSelection([quote, 0], [control, 0]))?.selector).toEqual(
      selector(quote.data),
    );
    expect(capture(source, nativeSelection([quote, 0], [control, 1]))).toBeNull();
  });

  it("keeps exact multiline Unicode text and omits interior controls and hidden text", () => {
    const first = textNode("Before 😀 ");
    const code = textNode("first line\r\n  second line\t🚀");
    const source = assistantSource(
      new SelectionNode("P").append(first, new SelectionNode("EM").append(textNode("cafe\u0301"))),
      new SelectionNode("BUTTON").append(textNode("Copy")),
      new SelectionNode("SPAN", "", { hidden: "" }).append(textNode("Hidden")),
      new SelectionNode("H2", "", { class: "sr-only" }).append(textNode("Footnotes")),
      new SelectionNode("DIV", "", { class: "chat-markdown-codeblock-header select-none" }).append(
        textNode("text"),
      ),
      new SelectionNode("PRE").append(new SelectionNode("CODE").append(code)),
    );
    expect(
      capture(source, nativeSelection([first, 0], [code, code.length], true))?.selector,
    ).toEqual(selector("Before 😀 cafe\u0301\nfirst line\r\n  second line\t🚀"));
    expect(capture(source, nativeSelection([source, 3], [code, code.length]))?.selector.text).toBe(
      code.data,
    );
  });
});

describe("captureAssistantTextSelections across a work row", () => {
  const scoped = {
    "data-assistant-citation-environment": "environment",
    "data-assistant-citation-thread": "thread",
  };

  function twoParagraphs(secondAttributes: Record<string, string> = scoped) {
    const first = textNode("First paragraph.");
    const second = textNode("Second paragraph.");
    const firstSource = assistantSourceFor(
      "message-1",
      scoped,
      new SelectionNode("P").append(first),
    );
    const secondSource = assistantSourceFor(
      "message-2",
      secondAttributes,
      new SelectionNode("P").append(second),
    );
    const viewport = new SelectionNode("MAIN").append(firstSource, workRow(), secondSource);
    return { first, second, firstSource, secondSource, viewport };
  }

  it.each([false, true])(
    "captures both paragraphs in order and excludes the work row, backwards=%s",
    (backwards) => {
      const { first, second, firstSource, secondSource, viewport } = twoParagraphs();
      const selection = nativeSelection([first, 0], [second, second.length], backwards);

      const captured = captureAll(viewport, selection);

      expect(captured?.selections.map((entry) => entry.source)).toEqual([
        firstSource,
        secondSource,
      ]);
      expect(captured?.selections.map((entry) => entry.selector)).toEqual([
        selector(first.data),
        selector(second.data),
      ]);
      expect(
        captured?.selections.map((entry) => entry.source.dataset.assistantCitationSource),
      ).toEqual(["message-1", "message-2"]);
      expect(captured?.selections[0]?.range.startContainer).toBe(first);
      expect(captured?.selections[1]?.range.endContainer).toBe(second);
      expect(capture(viewport, nativeSelection([first, 0], [second, second.length]))).toBeNull();
    },
  );

  it("slices partial paragraphs at both ends of the drag", () => {
    const { first, second, viewport } = twoParagraphs();
    const captured = captureAll(viewport, nativeSelection([first, 6], [second, "Second ".length]));

    expect(captured?.selections.map((entry) => entry.selector.text)).toEqual([
      "paragraph.",
      "Second ",
    ]);
    expect(captured?.selections[0]?.range.startOffset).toBe(6);
    expect(captured?.selections[1]?.range.endOffset).toBe("Second ".length);
  });

  it("excludes expanded log detail between the paragraphs", () => {
    const first = textNode("First paragraph.");
    const second = textNode("Second paragraph.");
    const viewport = new SelectionNode("MAIN").append(
      assistantSourceFor("message-1", scoped, new SelectionNode("P").append(first)),
      new SelectionNode("DIV", "", { "data-timeline-row-kind": "work" }).append(
        new SelectionNode("DIV").append(textNode("tool output detail")),
      ),
      assistantSourceFor("message-2", scoped, new SelectionNode("P").append(second)),
    );

    const captured = captureAll(viewport, nativeSelection([first, 0], [second, second.length]));

    expect(captured?.selections.map((entry) => entry.selector.text)).toEqual([
      first.data,
      second.data,
    ]);
  });

  it("rejects the span when user prose sits between the paragraphs", () => {
    const first = textNode("First paragraph.");
    const second = textNode("Second paragraph.");
    const viewport = new SelectionNode("MAIN").append(
      assistantSourceFor("message-1", scoped, new SelectionNode("P").append(first)),
      workRow(),
      new SelectionNode("DIV").append(textNode("User words.")),
      assistantSourceFor("message-2", scoped, new SelectionNode("P").append(second)),
    );

    expect(captureAll(viewport, nativeSelection([first, 0], [second, second.length]))).toBeNull();
  });

  it("rejects the span when the paragraphs belong to another thread", () => {
    const { first, second, viewport } = twoParagraphs({
      ...scoped,
      "data-assistant-citation-thread": "other-thread",
    });

    expect(captureAll(viewport, nativeSelection([first, 0], [second, second.length]))).toBeNull();
  });

  it("rejects the span when no work row separates the paragraphs", () => {
    const first = textNode("First paragraph.");
    const second = textNode("Second paragraph.");
    const viewport = new SelectionNode("MAIN").append(
      assistantSourceFor("message-1", scoped, new SelectionNode("P").append(first)),
      assistantSourceFor("message-2", scoped, new SelectionNode("P").append(second)),
    );

    expect(captureAll(viewport, nativeSelection([first, 0], [second, second.length]))).toBeNull();
  });
});

describe("createAssistantTextSelector", () => {
  it("keeps exact selected whitespace while normalizing its UTF-16 positions", () => {
    const text = "Before \n  quote\t \n after";
    expect(
      createAssistantTextSelector(text, "Before \n".length, "Before \n  quote\t".length),
    ).toEqual({
      text: "  quote\t",
      start: 6,
      end: 13,
      prefix: "Before",
      suffix: "after",
    });
  });

  it("preserves multiline quotes and their matching location through a citation URL", () => {
    const quote = "selected\r\n  code 🚀";
    const prefix = "x".repeat(ASSISTANT_CITATION_CONTEXT_LENGTH - 1);
    const suffix = "y".repeat(ASSISTANT_CITATION_CONTEXT_LENGTH - 1);
    const text = `${quote} elsewhere\n😀${prefix}${quote}${suffix}🚀`;
    const rawStart = text.lastIndexOf(quote);
    const captured = createAssistantTextSelector(text, rawStart, rawStart + quote.length);
    const start = "selected code 🚀 elsewhere 😀".length + prefix.length;
    const end = start + "selected code 🚀".length;
    expect(captured).toEqual({ text: quote, start, end, prefix, suffix });

    const parsed = roundTripSelector(captured!);
    expect(parsed).toMatchObject(captured!);
    expect(findAssistantCitationText(text, parsed!)).toEqual({ start, end });
    expect(findAssistantCitationText(`Inserted paragraph.\n${text}`, parsed!)).toEqual({
      start: "Inserted paragraph. ".length + start,
      end: "Inserted paragraph. ".length + end,
    });
  });
});

describe("findAssistantCitationText", () => {
  it("finds a unique quote when insertion before it shifts its offsets", () => {
    expect(
      findAssistantCitationText(
        "An inserted paragraph. Before the selected text after.",
        selector("selected text", { start: 11, end: 24, prefix: "Before the ", suffix: " after." }),
      ),
    ).toEqual({ start: 34, end: 47 });
  });

  it("uses both context sides when each side alone matches several repeated quotes", () => {
    const text = "left quote one; other quote two; left quote two";
    expect(
      findAssistantCitationText(
        text,
        selector("quote", { start: 5, end: 10, prefix: "left ", suffix: " two" }),
      ),
    ).toEqual({ start: 38, end: 43 });
  });

  it("does not guess between quotes without context, even at the saved position", () => {
    expect(findAssistantCitationText("quote / quote", selector("quote"))).toBeNull();
  });

  it("matches multiline code after indentation, tabs, and line endings change", () => {
    const quote = "if (ready) {\r\n    run();\r\n}";
    expect(
      findAssistantCitationText(
        "Example:\nif (ready) {\n\trun();\n}\nDone.",
        selector(quote, { prefix: "Example:\n", suffix: "\nDone." }),
      ),
    ).toEqual({ start: 9, end: 30 });
  });
});
