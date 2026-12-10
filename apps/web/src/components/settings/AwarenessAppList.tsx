import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { awarenessAppKey, awarenessAppSuggestions, groupAwarenessApps } from "./awarenessApps";

export function AwarenessAppList({
  apps,
  suggestions = [],
  disabled,
  onAdd,
  onRemove,
}: {
  readonly apps: readonly string[];
  readonly suggestions?: readonly string[];
  readonly disabled: boolean;
  readonly onAdd: (app: string) => void;
  readonly onRemove: (apps: readonly string[]) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const groups = groupAwarenessApps(apps);
  const options = awarenessAppSuggestions(suggestions, apps);
  const draftKey = awarenessAppKey(draft);
  const duplicate = draftKey.length > 0 && groups.some((group) => group.key === draftKey);
  const add = () => {
    const app = draft.trim();
    if (disabled || app.length === 0 || duplicate) return;
    onAdd(app);
    setDraft("");
  };
  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`Tess can notice any app. Add one to keep it private.`}
        </p>
      ) : (
        <ul className="flex flex-wrap gap-2" aria-label={gt`Apps Tess never records`}>
          {groups.map((group) => (
            <li key={group.key}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                aria-label={gt`Remove ${{ app: group.label }}`}
                onClick={() => onRemove(group.values)}
              >
                {group.label} <span aria-hidden>×</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Input
          aria-label={gt`App name`}
          placeholder={gt`App name`}
          value={draft}
          maxLength={160}
          disabled={disabled}
          className="min-w-48 flex-1"
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={disabled || draft.trim().length === 0 || duplicate}
        >
          {gt`Add app`}
        </Button>
      </form>
      {options.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">{gt`Recently used`}</span>
          {options.slice(0, 8).map((app) => (
            <Button
              key={app}
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              aria-label={gt`Never record ${{ app }}`}
              onClick={() => onAdd(app)}
            >
              {app}
            </Button>
          ))}
        </div>
      ) : null}
      {duplicate ? (
        <p className="text-xs text-muted-foreground">{gt`Already in the list.`}</p>
      ) : null}
    </div>
  );
}
