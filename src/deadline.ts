export function deadlineExceeded(): Error {
  return Object.assign(new Error('Deadline exceeded.'), { name: 'DeadlineExceeded' });
}

/**
 * Runs work with a signal that aborts after `ms` or when `parent` aborts. The returned promise
 * settles by then even if the work ignores its signal (for example a request sleeping through a
 * Discord rate limit); a late result or rejection is discarded.
 */
export function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(deadlineExceeded()), ms);
  const forward = (): void => controller.abort(parent?.reason);
  if (parent?.aborted) forward();
  else parent?.addEventListener('abort', forward, { once: true });
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(controller.signal.reason);
    if (controller.signal.aborted) stop();
    else controller.signal.addEventListener('abort', stop, { once: true });
    let task: Promise<T>;
    try {
      task = Promise.resolve(work(controller.signal));
    } catch (error) {
      task = Promise.reject(error);
    }
    task.then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener('abort', forward);
  });
}
