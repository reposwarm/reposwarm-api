// Host control: the only place the API starts, stops or signals host processes.
// Off unless ENABLE_HOST_CONTROL=true. When on, it acts only on the fixed
// services below, runs fixed argument lists (never a shell string), and signals
// a pid only when it comes from that service's pid file AND the process runs in
// that service's directory.
import { Request, Response, NextFunction } from 'express'
import { execFileSync, spawn } from 'child_process'
import { readFileSync, writeFileSync, rmSync, readlinkSync, realpathSync } from 'fs'
import { join } from 'path'
import os from 'os'
import { logger } from '../middleware/logger.js'

export const INSTALL_DIR = process.env.REPOSWARM_INSTALL_DIR || join(os.homedir(), 'reposwarm')
export const KNOWN_SERVICES = ['api', 'worker', 'temporal', 'ui']
export const WORKER_IDS = ['worker-1', 'investigate-worker-1']
export const COMPOSE_FILE = join(INSTALL_DIR, 'temporal', 'docker-compose.yml')

export const HOST_CONTROL_OFF =
  'Host control is off. Set ENABLE_HOST_CONTROL=true on the API server to let it start, stop, restart and upgrade services on its host.'

// Exactly `true` or `1`; no case or space folding.
export function hostControlEnabled(): boolean {
  const v = process.env.ENABLE_HOST_CONTROL
  return v === 'true' || v === '1'
}

// Route guard: answers 403 before any name check or command.
export function requireHostControl(_req: Request, res: Response, next: NextFunction) {
  if (!hostControlEnabled()) return res.status(403).json({ error: HOST_CONTROL_OFF })
  next()
}

export function isKnownService(name: string): boolean {
  return KNOWN_SERVICES.includes(name)
}

export function serviceDir(service: string): string {
  return join(INSTALL_DIR, service)
}

// What each service's own process looks like (CLI: venv python -m src.worker,
// npm start / npm run dev; this API: python3 -m src.worker, npm start).
const SERVICE_CMD: Record<string, RegExp> = { worker: /python/, ui: /\b(npm|node|next)/ }

// Keys that change which program runs or what it loads. Dropped from the UI's
// .env when we start it (the worker's .env goes through an allow-list instead,
// see workerEnvKeyAllowed in routes/workers.ts).
const EXEC_ENV_KEY = /^(PATH|LD_.*|DYLD_.*|PYTHON.*|NODE_OPTIONS|NODE_PATH|NPM_CONFIG_.*|BASH_ENV|ENV|SHELL|IFS)$/i

// Control characters and Unicode line breaks: a value holding one could end a
// .env line early for whoever parses the file next.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
export const UNSAFE_ENV_VALUE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/

export function dropExecKeys(vars: Record<string, string>): Record<string, string> {
  return keepEnv('ui', vars, (k, v) => !EXEC_ENV_KEY.test(k) && !UNSAFE_ENV_VALUE.test(v))
}

// Filter a service's .env for a start and log the NAMES (never values) of the
// keys left out, once per call. Each start calls this once.
export function keepEnv(service: string, vars: Record<string, string>, keep: (k: string, v: string) => boolean): Record<string, string> {
  const kept: Record<string, string> = {}
  const dropped: string[] = []
  for (const [k, v] of Object.entries(vars)) {
    if (keep(k, v)) kept[k] = v
    else dropped.push(k.slice(0, 64))
  }
  if (dropped.length) {
    logger.warn({ service, dropped: dropped.slice(0, 20), count: dropped.length },
      `${service} .env: ${dropped.length} key(s) not passed to the started process (not a known setting, or a value with a control character)`)
  }
  return kept
}

// Same pid file the CLI local install writes: <install>/<svc>/<svc>.pid
function pidFile(service: string): string {
  return join(serviceDir(service), `${service}.pid`)
}

// Seams the tests stub; nothing else touches the process table.
export const hostProc = {
  // Working directory and command of a process, or null when it cannot be read.
  inspect(pid: number): { cwd: string, cmd: string } | null {
    if (process.platform === 'linux') {
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').join(' ')
        return { cwd: readlinkSync(`/proc/${pid}/cwd`), cmd }
      } catch { return null }
    }
    // shortcut: lsof for macOS only; other OSes get no host control until someone needs it.
    if (process.platform !== 'darwin') return null
    try {
      const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fcn'], { encoding: 'utf-8', timeout: 3000 })
      const field = (k: string) => out.split('\n').find(l => l.startsWith(k))?.slice(1)
      const cwd = field('n'), cmd = field('c')
      return cwd && cmd ? { cwd, cmd } : null
    } catch { return null }
  },
  sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  },
}

function samePath(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b) } catch { return false }
}

export function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

// The pid of a service we started (or the CLI started), or 0. Never a guess.
export function ownedPid(service: string): number {
  if (service === 'api') return process.pid
  if (!isKnownService(service) || service === 'temporal') return 0
  let raw: string
  try { raw = readFileSync(pidFile(service), 'utf-8').trim() } catch { return 0 }
  if (!/^[0-9]{1,9}$/.test(raw)) return 0
  const pid = Number(raw)
  if (pid <= 1 || pid === process.pid || !isRunning(pid)) return 0
  // Proof it is ours: it runs in the service directory AND looks like that service.
  // A reused pid (say, a shell sitting in that directory) fails the command check.
  const info = hostProc.inspect(pid)
  if (!info || !samePath(info.cwd, serviceDir(service)) || !SERVICE_CMD[service].test(info.cmd)) return 0
  return pid
}

// SIGTERM, wait, then SIGKILL only if the same pid is still ours.
// pid 0 = nothing of ours was running. The pid file is kept when the process survived.
export async function stopOwned(service: string): Promise<{ pid: number, stopped: boolean }> {
  const pid = ownedPid(service)
  if (!pid || service === 'api') return { pid: 0, stopped: false }
  try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
  await hostProc.sleep(2000)
  if (ownedPid(service) === pid) {
    try { process.kill(pid, 'SIGKILL') } catch { /* */ }
    await hostProc.sleep(200)
  }
  if (ownedPid(service) === pid) return { pid, stopped: false }
  rmSync(pidFile(service), { force: true })
  return { pid, stopped: true }
}

// Start a fixed command in the service directory and record its pid.
// Refuses to start a second copy (returns -1) so the pid file always names the one running.
// fileEnv must already be filtered by the caller (workerEnv / dropExecKeys).
export function startDetached(service: string, cmd: string, args: string[], fileEnv: Record<string, string>): number {
  if (ownedPid(service)) return -1
  const env: NodeJS.ProcessEnv = { ...process.env, ...fileEnv }
  const child = spawn(cmd, args, { cwd: serviceDir(service), env, detached: true, stdio: 'ignore' })
  child.on('error', (err) => { logger.error({ service, error: err.message }, `spawn ${cmd} failed`) })
  child.unref()
  const pid = child.pid || 0
  if (pid) {
    try { writeFileSync(pidFile(service), String(pid)) } catch (e: any) { logger.error({ service, error: e.message }, 'could not write pid file') }
  }
  return pid
}

// docker compose on our own compose file only; args are literals from the routes.
export function compose(args: string[]): void {
  execFileSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], { timeout: 30000 })
}
