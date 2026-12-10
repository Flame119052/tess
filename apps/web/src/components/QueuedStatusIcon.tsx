import { HourglassIcon } from "lucide-react";
import type { ComponentProps } from "react";

/** The static mark for a run waiting in the load guard queue; it never animates. */
export function QueuedStatusIcon(props: ComponentProps<typeof HourglassIcon>) {
  return <HourglassIcon {...props} />;
}
