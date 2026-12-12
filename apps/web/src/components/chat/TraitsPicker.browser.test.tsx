import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { describeComposerEffort } from "./ComposerModelEffort";
import { markOpenToEffort } from "./composerEventScope";
import { TraitsPicker, type TraitsSelectionInput } from "./TraitsPicker";

const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "astra",
    name: "GPT-6.3 Astra",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          type: "select",
          id: "reasoningEffort",
          role: "reasoning",
          label: "Reasoning",
          currentValue: "low",
          options: [
            { id: "low", label: "Low", isDefault: true },
            { id: "high", label: "High" },
            {
              id: "persistent",
              label: "Persistent",
              description: "Keep working on long-running tasks",
            },
          ],
        },
        { id: "notify", label: "Notify on completion", type: "boolean", currentValue: false },
      ],
    },
  },
  { slug: "plain", name: "Plain", isCustom: false, capabilities: { optionDescriptors: [] } },
];

function Harness({ model = "astra" }: { model?: string }) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>();
  const input: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    models,
    model,
    modelOptions: options,
    onModelOptionsChange: setOptions,
  };
  return (
    <>
      <TraitsPicker
        {...input}
        composer={{ summary: describeComposerEffort(input, "bars", "sm").suffix }}
      />
      <output>{JSON.stringify(options ?? [])}</output>
    </>
  );
}

it("opens on the current effort from the keyboard, keeps explicit settings and resets", async () => {
  await using screen = await render(<Harness />, { router: false });
  const trigger = screen.getByRole("button", { name: /Harness settings/ });
  await expect.element(trigger).toHaveAttribute("data-composer-shortcut", "composer.effort");
  const button = trigger.element() as HTMLButtonElement;
  button.focus();
  markOpenToEffort(button);
  button.click();
  const low = page.getByRole("menuitemradio", { name: /Low/ });
  await expect.element(low).toHaveFocus();
  await expect.element(low).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await expect.element(trigger).toHaveTextContent("Persistent");
  const output = screen.getByRole("status");
  await expect.element(output).toHaveTextContent('[{"id":"reasoningEffort","value":"persistent"}]');
  await userEvent.click(trigger);
  const persistent = page.getByRole("menuitemradio", { name: /Persistent/ });
  await expect.element(persistent).toHaveAttribute("aria-checked", "true");
  await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Notify on completion" }));
  await expect
    .element(output)
    .toHaveTextContent(
      '[{"id":"reasoningEffort","value":"persistent"},{"id":"notify","value":true}]',
    );
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByRole("menuitem", { name: "Reset to defaults" }));
  await expect.element(output).toHaveTextContent("[]");
  await expect.element(trigger).toHaveAccessibleName(/Harness settings, Low/);
  await screen.rerender(<Harness model="plain" />);
  await expect.element(trigger).not.toBeInTheDocument();
});
