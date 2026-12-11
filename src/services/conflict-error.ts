/**
 * ConflictError represents a request that is valid but cannot be completed
 * because the current resource state requires a different workflow.
 */
export class ConflictError extends Error {
  public readonly status: 409;
  public readonly code: 'conflict';

  constructor(message: string) {
    super(message);
    this.status = 409;
    this.code = 'conflict';
    this.name = 'ConflictError';
    Object.setPrototypeOf(this, ConflictError.prototype);
  }
}
