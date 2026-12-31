type ValidationIssue = { message?: string };

type ValidationContext = {
  value?: unknown;
  errors?: ValidationIssue[];
};

/**
 * Build a TypeBox `error` callback that replaces the reported issue message
 * with a human-readable one. Returning undefined keeps Elysia on its RFC 9457
 * validation problem document response path.
 */
export function validationMessage(
  message: string | ((value: unknown) => string)
) {
  return (context: ValidationContext): undefined => {
    const resolved =
      typeof message === "function" ? message(context.value) : message;
    const first = context.errors?.[0];
    if (first) first.message = resolved;
    return undefined;
  };
}
