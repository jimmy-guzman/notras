/**
 * A failure the app expects, whose message is the reason the user reads. Any
 * other thrown `Error` is a bug: it is logged and the user reads generic text.
 */
export class ExpectedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExpectedError";
  }
}
