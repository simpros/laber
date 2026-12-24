import { Icon } from "@laber/ui";

export default function HostBadge({
  name,
  isLocal,
}: {
  name: string;
  isLocal: boolean;
}) {
  return (
    <span
      title={isLocal ? "Runs on this machine" : `Runs on ${name} over SSH`}
      className={`inline-flex max-w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-xs font-medium ${
        isLocal
          ? "bg-surface-3 text-text-secondary"
          : "bg-accent/10 text-accent"
      }`}
    >
      <Icon size="sm">
        <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
        <rect x="2" y="9" width="12" height="4.5" rx="1" />
        <path d="M4.5 4.75h.01M4.5 11.25h.01" />
      </Icon>
      <span className="sr-only">Host: </span>
      <span className="truncate">{name}</span>
    </span>
  );
}
