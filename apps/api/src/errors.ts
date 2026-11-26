import type { ActionStatus } from "@consent-layer/core";

export class NotFoundError extends Error {}

export class ConflictError extends Error {
  constructor(
    message: string,
    readonly status?: ActionStatus,
  ) {
    super(message);
  }
}

/** Over a proposal rate limit: 429, nothing recorded. */
export class TooManyRequestsError extends Error {}
