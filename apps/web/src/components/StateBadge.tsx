import { Icon, StatusBadge, cn } from "@laber/ui";
import type { StackHeadline } from "@/lib/stack-state";

const MARKERS = {
  dot: undefined,
  ring: (
    <span
      aria-hidden
      className="h-1.5 w-1.5 rounded-full border-[1.5px] border-current"
    />
  ),
  pin: (
    <Icon size="sm">
      <path d="M5.5 2h5M6.5 2v4.2L4.5 9h7l-2-2.8V2M8 9v5" />
    </Icon>
  ),
};

export default function StateBadge({
  headline,
  className,
}: {
  headline: StackHeadline;
  className?: string;
}) {
  return (
    <StatusBadge
      tone={headline.tone}
      marker={MARKERS[headline.marker]}
      className={cn(
        "rounded-full px-2 whitespace-nowrap",
        headline.marker === "pin" && "text-text-primary",
        className
      )}
    >
      {headline.label}
    </StatusBadge>
  );
}
