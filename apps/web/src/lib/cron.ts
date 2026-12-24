type Field = { allowed: Set<number>; wildcard: boolean };

type ParsedCron = {
  minute: Field;
  hour: Field;
  dayOfMonth: Field;
  month: Field;
  dayOfWeek: Field;
};

const ALIASES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

function parseInteger(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
  normalize?: (value: number) => number
): Field {
  const wildcard = raw === "*";
  const allowed = new Set<number>();
  for (const part of raw.split(",")) {
    if (part === "") throw new Error(`Invalid ${label} field`);
    const [base, stepRaw, extra] = part.split("/");
    if (extra !== undefined) throw new Error(`Invalid ${label} field`);
    let step = 1;
    if (stepRaw !== undefined) {
      const parsedStep = parseInteger(stepRaw);
      if (parsedStep === null || parsedStep < 1) {
        throw new Error(`Invalid ${label} step`);
      }
      step = parsedStep;
    }
    if (base === undefined || base === "") {
      throw new Error(`Invalid ${label} field`);
    }
    let start: number;
    let end: number;
    if (base === "*") {
      start = min;
      end = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid ${label} range`);
      }
      const a = parseInteger(bounds[0]!);
      const b = parseInteger(bounds[1]!);
      if (a === null || b === null || a > b) {
        throw new Error(`Invalid ${label} range`);
      }
      start = a;
      end = b;
    } else {
      const value = parseInteger(base);
      if (value === null) throw new Error(`Invalid ${label} field`);
      start = value;
      end = stepRaw !== undefined ? max : value;
    }
    if (start < min || end > max) {
      throw new Error(`${label} value out of range`);
    }
    for (let value = start; value <= end; value += step) {
      allowed.add(normalize ? normalize(value) : value);
    }
  }
  if (allowed.size === 0) throw new Error(`Invalid ${label} field`);
  return { allowed, wildcard };
}

function parseCronExpression(expression: string): ParsedCron {
  const trimmed = expression.trim();
  if (trimmed === "") throw new Error("Expression is empty");
  const expanded = ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      "Expected 5 space-separated fields (minute hour day month weekday)"
    );
  }
  return {
    minute: parseField(parts[0]!, 0, 59, "minute"),
    hour: parseField(parts[1]!, 0, 23, "hour"),
    dayOfMonth: parseField(parts[2]!, 1, 31, "day-of-month"),
    month: parseField(parts[3]!, 1, 12, "month"),
    dayOfWeek: parseField(parts[4]!, 0, 7, "weekday", (value) =>
      value === 7 ? 0 : value
    ),
  };
}

function sortedValues(field: Field): number[] {
  return Array.from(field.allowed).sort((a, b) => a - b);
}

export function nextCronRun(
  expression: string,
  from: Date = new Date()
): Date | null {
  let parsed: ParsedCron;
  try {
    parsed = parseCronExpression(expression);
  } catch {
    return null;
  }
  const hours = sortedValues(parsed.hour);
  const minutes = sortedValues(parsed.minute);
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  if (start.getTime() <= from.getTime()) {
    start.setMinutes(start.getMinutes() + 1);
  }
  const limit = new Date(start.getTime());
  limit.setFullYear(limit.getFullYear() + 5);
  let cursor = new Date(
    start.getFullYear(),
    start.getMonth(),
    start.getDate()
  );
  while (cursor.getTime() <= limit.getTime()) {
    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    const day = cursor.getDate();
    if (parsed.month.allowed.has(month + 1)) {
      const domOk = parsed.dayOfMonth.allowed.has(day);
      const dowOk = parsed.dayOfWeek.allowed.has(cursor.getDay());
      const dayOk =
        parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard
          ? true
          : parsed.dayOfMonth.wildcard
            ? dowOk
            : parsed.dayOfWeek.wildcard
              ? domOk
              : domOk || dowOk;
      if (dayOk) {
        for (const hour of hours) {
          for (const minute of minutes) {
            const candidate = new Date(
              year,
              month,
              day,
              hour,
              minute,
              0,
              0
            );
            if (
              candidate.getFullYear() !== year ||
              candidate.getMonth() !== month ||
              candidate.getDate() !== day ||
              candidate.getHours() !== hour ||
              candidate.getMinutes() !== minute
            ) {
              continue;
            }
            if (candidate.getTime() >= start.getTime()) return candidate;
          }
        }
      }
    }
    cursor = new Date(year, month, day + 1);
  }
  return null;
}

export function cronScheduleError(
  expression: string,
  from: Date = new Date()
): string | null {
  try {
    parseCronExpression(expression);
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid schedule";
  }
  if (nextCronRun(expression, from) === null) {
    return "Expression has no future occurrences";
  }
  return null;
}
