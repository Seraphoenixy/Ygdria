export class NotFoundError extends Error {
  constructor(message = "Not found") {
    super(message);
  }
}
export class ConflictError extends Error {
  constructor(
    message = "Note changed elsewhere; refresh before saving.",
    public readonly currentVersion?: number,
  ) {
    super(message);
  }
}
