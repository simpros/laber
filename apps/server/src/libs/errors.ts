import { HTTPError } from "elysia";

export class DomainError extends HTTPError.id("ACTION_FAILED", 500) {}

export class NotFoundError extends HTTPError.id("NOT_FOUND", 404) {}

export class ConflictError extends HTTPError.id("CONFLICT", 409) {}

export class InputError extends HTTPError.id("VALIDATION", 400) {}

export class ActionFailedError extends DomainError {}

export class UnauthorizedError extends HTTPError.id("UNAUTHORIZED", 401) {
  override readonly detail = "Unauthorized";
}
