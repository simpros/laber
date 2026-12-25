import { toneSurface, toneText, type Tone } from "@laber/ui";

export function isRecord(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Docker states are not stack/activity statuses; an unclassifiable
// container reads danger so it gets attention.
const CONTAINER_TONE = new Map<string, Tone>([
  ["running", "success"],
  ["exited", "warning"],
  ["stopped", "warning"],
]);

function containerTone(state: string): Tone {
  return CONTAINER_TONE.get(state) ?? "danger";
}

export function statusColor(state: string) {
  return toneText(containerTone(state));
}

export function containerStatusBg(state: string) {
  return toneSurface(containerTone(state));
}

export function timeAgo(iso: string | null) {
  if (!iso) return "never";
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

// Unit, its minutes, and the age from which it is used.
const AGE_UNITS = [
  ["month", MONTH, 2 * MONTH],
  ["week", WEEK, 2 * WEEK],
  ["day", DAY, DAY],
  ["hour", HOUR, HOUR],
] as const;

// "3 weeks ago"; empty when there is no usable date.
export function longAge(iso: string | null): string {
  if (!iso) return "";
  const minutes = Math.floor(
    (Date.now() - new Date(iso).getTime()) / 60000
  );
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < HOUR) return `${minutes} min ago`;
  if (minutes >= DAY && minutes < 2 * DAY) return "yesterday";
  const [unit, size] = AGE_UNITS.find(([, , from]) => minutes >= from)!;
  const count = Math.floor(minutes / size);
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
