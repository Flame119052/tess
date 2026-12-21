import { T, useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Checkbox } from "../ui/checkbox";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import {
  miniMaxAdvisors,
  nativeProviderCommand,
  nativeProviderPrefix,
} from "./nativeProviderCommand";

export function NativeProviderControls(
  props: Pick<
    Parameters<typeof nativeProviderCommand>[0],
    "provider" | "instance" | "model" | "models"
  > & {
    disabled: boolean;
    run: (command: string) => void;
    size: ComposerControlSize;
  },
) {
  const gt = useGT();
  const mini = props.provider === "minimaxCode";
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState(mini ? "session" : "status");
  const [advisor, setAdvisor] = useState("off");
  const [ptc, setPtc] = useState(false);
  const [lightweight, setLightweight] = useState(false);
  if (!nativeProviderPrefix(props.provider, props.instance)) return null;
  const actions = mini
    ? ([
        ["session", gt`New session`],
        ["plugins", gt`Manage plugins`],
      ] as const)
    : ([
        ["status", gt`Check OpenCode routing`],
        ["router", gt`Show Auto settings`],
        ["setup", gt`Connect OpenCode`],
        ["model", gt`Set the selected model in OpenCode`],
        ["off", gt`Restore previous OpenCode settings`],
      ] as const);
  const command = open
    ? nativeProviderCommand({ ...props, action, advisor, ptc, lightweight })
    : null;
  return (
    <>
      <ComposerControl
        size={props.size}
        disabled={props.disabled}
        aria-haspopup="dialog"
        onClick={() => {
          setAction(mini ? "session" : "status");
          setAdvisor("off");
          setPtc(false);
          setLightweight(false);
          setOpen(true);
        }}
      >
        {mini ? gt`Advisor` : gt`Nexus`}
      </ComposerControl>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup className="max-w-lg">
            <DialogHeader>
              <DialogTitle>{mini ? gt`MiniMax Code · Advisor` : gt`Nexus · OpenCode`}</DialogTitle>
              <DialogDescription>
                {mini
                  ? gt`Opens a separate session with the terminal’s account and billing settings. Choosing an advisor enables Advisor in MiniMax and can use extra credits. Use /advisor to adjust effort or turn it off.`
                  : gt`Uses the terminal’s Nexus account. Connecting, changing the model or restoring settings changes OpenCode on this machine. Plan coverage varies by model.`}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-3 text-sm">
                <Select
                  value={action}
                  onValueChange={(v) => {
                    if (v) setAction(v);
                  }}
                >
                  <SelectTrigger aria-label={gt`Action`}>
                    <SelectValue>{actions.find(([id]) => id === action)?.[1]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {actions.map(([id, label]) => (
                      <SelectItem key={id} value={id}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {action === "session" ? (
                  <>
                    <Select
                      value={advisor}
                      onValueChange={(v) => {
                        if (v) setAdvisor(v);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Advisor`}>
                        <SelectValue>
                          {gt`Advisor`} · {advisor === "off" ? gt`Off` : advisor}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value="off">
                          <T>Off</T>
                        </SelectItem>
                        {miniMaxAdvisors(props.models).map((value) => (
                          <SelectItem value={value} key={value}>
                            {value}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <label className="flex items-center gap-2">
                      <Checkbox checked={ptc} onCheckedChange={setPtc} />
                      <T>Programmatic tool calling</T>
                    </label>
                    <label className="flex items-center gap-2">
                      <Checkbox checked={lightweight} onCheckedChange={setLightweight} />
                      <T>Lightweight mode</T>
                    </label>
                  </>
                ) : null}
                {command ? (
                  <code className="break-all rounded-md bg-muted p-2 font-mono text-xs">
                    {command}
                  </code>
                ) : (
                  <p role="alert">
                    <T>Choose an available model first.</T>
                  </p>
                )}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={!command || props.disabled}
                onClick={() => {
                  if (command && !props.disabled) {
                    setOpen(false);
                    props.run(command);
                  }
                }}
              >
                <T>Run in new terminal</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
