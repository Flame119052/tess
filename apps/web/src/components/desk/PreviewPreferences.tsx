import { useGT } from "gt-react";

export function ProjectPreferences({ coordinators }: { coordinators: boolean }) {
  const gt = useGT();
  return (
    <p className="px-4 pb-4 text-sm text-muted-foreground">
      {coordinators
        ? gt`Assign a coordinator to your own projects · Coming soon`
        : gt`Editing project instructions here is coming soon. You can still edit AGENTS.md in the project folder.`}
    </p>
  );
}
