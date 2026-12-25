import { Icon } from "@laber/ui";

export default function HostBadge({
  name,
  isLocal,
}: {
  name: string;
  isLocal: boolean;
}) {
  return (
    <div
      title={isLocal ? "Runs on this machine" : `Runs on ${name} over SSH`}
      className="text-text-secondary flex min-w-0 items-start gap-1.5 text-xs"
    >
      <Icon size="sm">
        <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
        <rect x="2" y="9" width="12" height="4.5" rx="1" />
        <path d="M4.5 4.75h.01M4.5 11.25h.01" />
      </Icon>
      <span className="sr-only">Host: </span>
      <span className="wrap-anywhere">{isLocal ? "local" : name}</span>
    </div>
  );
}
