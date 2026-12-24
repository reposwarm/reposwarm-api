import { Request, Response, NextFunction } from 'express'

/**
 * Refuses (415) a request whose body express.json() did not read, e.g. the
 * form type `curl -d` sends by default. Without it the caller's options are
 * dropped without a word, and a start for one repo runs every repo.
 * It runs behind the login check, so a caller with no token gets 401.
 */
export async function refuseUnreadBody(req: Request, res: Response, next: NextFunction) {
  if (req.body !== undefined || !(await holdsBytes(req))) return next()
  res.status(415).json({ error: 'The request body was not read: send it as JSON, with the header Content-Type: application/json' })
}

/** Whether a body of at least one byte was sent. Only a chunked body (no length) has to be looked at. */
function holdsBytes(req: Request): Promise<boolean> | boolean {
  if (req.headers['transfer-encoding'] === undefined) return Number(req.headers['content-length']) > 0
  if (req.readableEnded) return false // looked at before: an unknown /v1 path runs through both mounts
  return new Promise(resolve => {
    req.once('data', () => resolve(true))
    req.once('end', () => resolve(false))
  })
}
