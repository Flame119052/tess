import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AwarenessAppList } from "./AwarenessAppList";

const buttonByLabel = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === label,
  );

const buttonByText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === text);

describe("AwarenessAppList", () => {
  it("groups duplicate app forms, removes them together, and adds new apps", async () => {
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    await using screen = await render(
      <AwarenessAppList
        apps={["1password", "com.1password.1password", "Slack"]}
        suggestions={["com.apple.Safari", "Slack"]}
        disabled={false}
        onAdd={onAdd}
        onRemove={onRemove}
      />,
    );
    const { container } = screen;

    const removePassword = buttonByLabel(container, "Remove 1Password");
    expect(removePassword?.textContent).toContain("1Password");
    await userEvent.click(removePassword!);
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(["1password", "com.1password.1password"]);

    const safari = buttonByLabel(container, "Never record Safari");
    expect(safari).toBeDefined();
    expect(buttonByLabel(container, "Never record Slack")).toBeUndefined();
    await userEvent.click(safari!);
    expect(onAdd).toHaveBeenCalledExactlyOnceWith("Safari");

    const input = container.querySelector<HTMLInputElement>("input")!;
    await userEvent.type(input, "My Notes");
    await userEvent.click(buttonByText(container, "Add app")!);
    expect(onAdd).toHaveBeenLastCalledWith("My Notes");
    expect(input.value).toBe("");

    await userEvent.type(input, "1password");
    expect(container.textContent).toContain("Already in the list.");
    expect(buttonByText(container, "Add app")?.hasAttribute("disabled")).toBe(true);
  });

  it("says any app can be noticed when the list is empty", async () => {
    await using screen = await render(
      <AwarenessAppList apps={[]} disabled={false} onAdd={vi.fn()} onRemove={vi.fn()} />,
    );
    expect(screen.container.textContent).toContain("Tess can notice any app.");
  });
});
