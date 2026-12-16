import type { ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import { studio } from "./experiment";

export function SettingsDetails({ label, children }: { label: string; children: ReactNode }) {
  if (!studio) return children;
  return (
    <details className="group/settings-detail min-w-0">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-2 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="size-3.5 shrink-0 group-open/settings-detail:rotate-90" />
        {label}
      </summary>
      {children}
    </details>
  );
}
