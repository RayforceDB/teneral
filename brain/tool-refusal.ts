/** Deterministic argument rejection before dispatch. Ordinary tool failures are not refusals. */
export class ToolRefusal extends Error {}
/** Repeating identical arguments cannot succeed, independently of mutable state. */
export class InvalidToolArguments extends ToolRefusal {
  constructor(message: string, readonly ignoreOnRetry?: 'next') { super(message); }
}
