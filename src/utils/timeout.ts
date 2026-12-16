/**
 * `call`, or `late()` thrown once `ms` have passed. A call that fails after
 * that is not an unhandled rejection.
 */
export function within<T>(call: Promise<T> | T, ms: number, late: () => Error): Promise<T> {
  const p = Promise.resolve(call)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), ms) })
  p.catch(() => {})
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer))
}
