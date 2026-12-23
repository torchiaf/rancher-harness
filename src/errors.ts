/** A failure caused by the pipeline itself (bad artifact, failed step, limit reached), as opposed to a user cancel. */
export class StepError extends Error {
  override name = 'StepError';
}

/**
 * The agent itself reported a failure in its artifact (`status` error / failed / blocked). Fails the step even when it
 * is optional: an optional step may be skipped when it does not apply or crashes, not when it ran and could not do its job.
 */
export class AgentFailure extends StepError {
  override name = 'AgentFailure';
  readonly status: string;

  constructor(status: string, message: string) {
    super(message);
    this.status = status;
  }

  /** `blocked` needs a human (credentials, access, missing input): retrying cannot help. */
  get retryable(): boolean {
    return this.status !== 'blocked';
  }
}

/** A step ran longer than `limits.stepTimeoutSec` (the time it waited for the user excluded). */
export class StepTimeout extends StepError {
  override name = 'StepTimeout';
}

/** Thrown when a run is cancelled; never retried. */
export class CancelledError extends Error {
  override name = 'CancelledError';
}

/** Aborts the current graph pass because the run restarts from a step; never retried, never fails the run. */
export class RerunInterrupt extends CancelledError {
  override name = 'RerunInterrupt';
}

/** A rerun request that cannot be honoured right now (409). */
export class RerunRejected extends Error {
  override name = 'RerunRejected';
}

/** Invalid harness.config.json. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Invalid harness.settings.json or settings update. */
export class SettingsError extends Error {
  override name = 'SettingsError';
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A chat message that cannot be sent now, or not to that agent. */
export class ChatRejected extends Error {}
