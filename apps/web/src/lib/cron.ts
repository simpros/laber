export function formatCronNextRun(iso: string, timeZone: string): string {
  const nextRun = new Date(iso);
  if (Number.isNaN(nextRun.getTime())) {
    throw new Error(`Invalid next run timestamp: ${iso}`);
  }
  const zone = timeZone || "UTC";
  const formatted = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  }).format(nextRun);
  return `${formatted} (${zone})`;
}
