import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { NativeProviderControls } from "./NativeProviderControls";

it("opens Advisor off, keeps foreign models out and launches only after confirmation", async () => {
  const commands: string[] = [];
  await using screen = await render(
    <NativeProviderControls
      size="sm"
      disabled={false}
      run={(command) => commands.push(command)}
      provider="minimaxCode"
      instance={{ driver: ProviderDriverKind.make("minimaxCode") }}
      model="minimax/task"
      models={[{ slug: "minimax/task" }, { slug: "minimax/reviewer" }, { slug: "other/foreign" }]}
    />,
  );
  await screen.getByRole("button", { name: "Advisor" }).click();
  await expect.element(page.getByText(/--advisor off/)).toBeVisible();
  await page.getByRole("combobox", { name: "Advisor" }).click();
  expect(page.getByText("other/foreign").query()).toBeNull();
  await page.getByRole("option", { name: "minimax/reviewer" }).click();
  await page.getByText("Programmatic tool calling").click();
  expect(commands).toEqual([]);
  await page.getByRole("button", { name: "Run in new terminal" }).click();
  expect(commands).toHaveLength(1);
  expect(commands[0]).toContain("mcode --model minimax/task --advisor minimax/reviewer --ptc");
});
it("previews the selected Nexus route and lets the user leave without making changes", async () => {
  const commands: string[] = [];
  await using screen = await render(
    <NativeProviderControls
      size="sm"
      disabled={false}
      run={(command) => commands.push(command)}
      provider="nexus"
      instance={{ driver: ProviderDriverKind.make("nexus") }}
      model="nexus-fireworks/one"
      models={[{ slug: "nexus-fireworks/one" }]}
    />,
  );
  await screen.getByRole("button", { name: "Nexus" }).click();
  await expect
    .element(page.getByText("env -u FIREWORKS_API_KEY -u NEXUS_API_KEY nexus opencode status"))
    .toBeVisible();
  await page.getByRole("combobox", { name: "Action" }).click();
  await page.getByRole("option", { name: "Set the selected model in OpenCode" }).click();
  await expect
    .element(page.getByText("env -u FIREWORKS_API_KEY -u NEXUS_API_KEY nexus opencode --model one"))
    .toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(commands).toEqual([]);
  await screen.getByRole("button", { name: "Nexus" }).click();
  await expect.element(page.getByText(/nexus opencode status/)).toBeVisible();
});
