import { useId, useState } from "react";
import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function SettingsAppPicker({
  apps,
  suggestions = [],
  disabled,
  inputLabel,
  onAdd,
  onRemove,
}: {
  readonly apps: readonly string[];
  readonly suggestions?: readonly string[];
  readonly disabled: boolean;
  readonly inputLabel?: string;
  readonly onAdd: (app: string) => void;
  readonly onRemove: (app: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  const [draft, setDraft] = useState("");
  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap gap-2">
        {apps.map((app) => (
          <Button
            key={app}
            size="sm"
            variant="outline"
            disabled={disabled}
            aria-label={gt`Remove ${{ app }}`}
            onClick={() => onRemove(app)}
          >
            {app} ×
          </Button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const app = draft.trim();
          if (!disabled && app && !apps.includes(app)) {
            onAdd(app);
            setDraft("");
          }
        }}
      >
        <Input
          aria-label={inputLabel ?? gt`App name or bundle identifier`}
          placeholder={inputLabel ?? gt`App name or bundle identifier`}
          list={id}
          value={draft}
          maxLength={160}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
        />
        <datalist id={id}>
          {suggestions
            .filter((app) => !apps.includes(app))
            .map((app) => (
              <option key={app} value={app} />
            ))}
        </datalist>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={disabled || !draft.trim() || apps.includes(draft.trim())}
        >{gt`Add app`}</Button>
      </form>
    </div>
  );
}
