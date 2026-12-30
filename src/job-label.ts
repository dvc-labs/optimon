/**
 * What a job record may be called and how it may end, without any other module: the public
 * dashboard image validates its export with this and must not need the bot's job reader.
 */
export type JobStatus = 'running' | 'succeeded' | 'failed' | 'interrupted';
export const JOB_STATUSES: readonly JobStatus[] = ['running', 'succeeded', 'failed', 'interrupted'];
export const JOB_LABEL_LIMIT = 60;
/** Letters, digits, spaces and a few separators: safe as Discord text and as dashboard text. */
const JOB_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} .,:·_()/+-]*$/u;

/** Whether a value is a label a record may carry; the public export validates with it too. */
export function isJobLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= JOB_LABEL_LIMIT &&
    value === value.trim() &&
    !/ {2}/.test(value) &&
    JOB_LABEL.test(value)
  );
}
