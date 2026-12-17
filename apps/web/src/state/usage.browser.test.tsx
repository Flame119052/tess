import { RegistryContext } from "@effect/atom-react";
import { AuthDiagnosticsReadScope, EnvironmentId, UsageDay } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { serverEnvironment } from "./server";
import { useUsage } from "./usage";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const input = {
  sinceDay: UsageDay.make("2026-08-10"),
  untilDay: UsageDay.make("2026-08-11"),
  timeZone: "UTC",
};

function View({ load }: { load: boolean }) {
  const { environments } = useUsage(input, new Set([second]), undefined, load);
  return <p>{environments.map((e) => e.label).join(" ")}</p>;
}

it("lists every machine on Limits without reading history and reads only the selected one for cost", async () => {
  const ids = [first, second];
  const presentations = new Map(
    ids.map((id) => [
      id,
      {
        connection: { phase: "connected" },
        entry: { target: { label: id }, pinned: false },
      },
    ]),
  );
  const auth = AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] });
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentPresentations.presentationsAtom, presentations],
      ...ids.flatMap((id) => [
        [environmentSession.sessionStateAtom(id), auth] as const,
        [serverEnvironment.usageModelFilterAtom(id), undefined] as const,
      ]),
    ],
  });
  const mounted = ids.flatMap((id) => [
    registry.mount(environmentSession.sessionStateAtom(id)),
    registry.mount(serverEnvironment.usageModelFilterAtom(id)),
  ]);
  const tree = (load: boolean) => (
    <RegistryContext.Provider value={registry}>
      <View load={load} />
    </RegistryContext.Provider>
  );
  const read = (environmentId: EnvironmentId) =>
    registry.getNodes().has(serverEnvironment.usageSummary({ environmentId, input }));
  try {
    await using screen = await render(tree(false));
    expect(screen.container.textContent).toBe("first second");
    expect(read(first)).toBe(false);
    expect(read(second)).toBe(false);
    await screen.rerender(tree(true));
    expect(read(second)).toBe(true);
    expect(read(first)).toBe(false);
  } finally {
    for (const unmount of mounted) unmount();
    registry.dispose();
  }
});
