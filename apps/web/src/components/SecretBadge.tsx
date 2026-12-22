import { StatusBadge, type Tone } from "@laber/ui";
import {
  chromeIsSecret,
  secretStatus,
  type SecrecyEntry,
  type SecretStatus,
} from "@/lib/masked-secret";

const META: Record<SecretStatus, { tone: Tone; label: string }> = {
  set: { tone: "success", label: "set" },
  unset: { tone: "warning", label: "unset" },
  modified: { tone: "success", label: "modified" },
  "will-clear": { tone: "warning", label: "will clear" },
};

export default function SecretBadge({ entry }: { entry: SecrecyEntry }) {
  if (!chromeIsSecret(entry)) return null;
  const meta = META[secretStatus(entry)];
  return (
    <StatusBadge
      tone={meta.tone}
      className="ml-2 shrink-0 text-[10px] whitespace-nowrap"
    >
      {meta.label}
    </StatusBadge>
  );
}
