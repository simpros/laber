import { Button, type ButtonSize } from "@laber/ui";
import type { LifecycleActionItem } from "@/lib/queries/actions";
import StableLabel from "./StableLabel";

export function LifecycleToolbar<TAction extends string>({
  actions,
  pendingAction,
  isPending,
  onAction,
  size = "sm",
  disabled,
}: {
  actions: LifecycleActionItem<TAction>[];
  pendingAction: TAction | undefined;
  isPending: boolean;
  onAction: (action: TAction) => void;
  size?: ButtonSize;
  disabled?: boolean;
}) {
  return (
    <>
      {actions.map((item) => (
        <Button
          key={item.action}
          variant={item.variant ?? "secondary"}
          size={size}
          className="max-sm:min-h-11"
          disabled={disabled || item.disabled || isPending}
          onClick={() => onAction(item.action)}
        >
          <StableLabel
            active={pendingAction === item.action}
            idle={item.label}
            alternate={item.pendingLabel}
          />
        </Button>
      ))}
    </>
  );
}

export default LifecycleToolbar;
