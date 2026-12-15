import { Router, Request, Response } from 'express'
import { ServiceInfo } from '../types/index.js'
import { logger } from '../middleware/logger.js'
import { sendError, scrub } from '../middleware/error-handler.js'
import { execFileSync } from 'child_process'
import { readFileSync, existsSync } from 'fs'
import { join, basename } from 'path'
import {
  INSTALL_DIR, KNOWN_SERVICES, COMPOSE_FILE, hostControlEnabled, requireHostControl, isKnownService,
  ownedPid, isRunning, stopOwned, startDetached, compose, hostProc, dropExecKeys,
} from '../utils/host-control.js'
import { workerEnv } from './workers.js'

const router = Router()
const DEFAULT_PORTS: Record<string, number> = {
  api: parseInt(process.env.PORT || '3000'),
  worker: 0,
  temporal: parseInt(process.env.TEMPORAL_GRPC_PORT || '7233'),
  ui: parseInt(process.env.UI_PORT || '3001'),
}

// systemd / docker probes run commands, so only when host control is on.
function detectManager(service: string): string {
  if (hostControlEnabled()) {
    try {
      const out = execFileSync('systemctl', ['is-active', `reposwarm-${service}`], { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (out === 'active') return 'systemd'
    } catch { /* */ }
    try {
      const out = execFileSync('docker', ['ps', '--filter', `name=${service}`, '--format', '{{.Names}}'], { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (out) return 'docker'
    } catch { /* */ }
  }
  if (ownedPid(service) > 0) return 'process'
  return ''
}

// Answer for an unknown service name, and for the API acting on itself.
function rejectName(name: string, res: Response): boolean {
  if (!isKnownService(name)) { res.status(404).json({ error: `Unknown service: ${name}` }); return true }
  if (name === 'api') { res.status(409).json({ error: 'The API cannot stop or start itself. Use: reposwarm restart api' }); return true }
  return false
}

function gatherServices(): ServiceInfo[] {
  return KNOWN_SERVICES.map(name => {
    const pid = ownedPid(name)
    return {
      name,
      pid,
      status: (pid > 0 && isRunning(pid)) ? 'running' as const : 'stopped' as const,
      port: DEFAULT_PORTS[name],
      manager: detectManager(name),
    }
  })
}

function readEnvFile(path: string): Record<string, string> {
  const vars: Record<string, string> = {}
  if (!existsSync(path)) return vars
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) vars[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1).trim()
  }
  return vars
}

// GET /services
router.get('/services', async (_req: Request, res: Response) => {
  res.json({ data: gatherServices() })
})

// GET /services/:name/logs
router.get('/services/:name/logs', async (req: Request, res: Response) => {
  const name = req.params.name as string
  if (!KNOWN_SERVICES.includes(name)) {
    return res.status(400).json({ error: `Unknown service: ${name}` })
  }

  const lines = parseInt(req.query.lines as string) || 50
  const candidates = [
    join(INSTALL_DIR, 'logs', `${name}.log`),
    join(INSTALL_DIR, name, `${name}.log`),
  ]

  for (const logFile of candidates) {
    if (!existsSync(logFile)) continue
    const content = readFileSync(logFile, 'utf-8')
    const allLines = content.split('\n').filter(l => l.trim())
    const tail = allLines.slice(-lines)
    // File name only, no server path; lines scrubbed of tokens like any log output.
    return res.json({ data: { service: name, logFile: basename(logFile), lines: tail.map(l => scrub(l, req)), total: allLines.length } })
  }

  res.json({ data: { service: name, logFile: null, lines: [], total: 0 } })
})

// POST /services/:name/restart
router.post('/services/:name/restart', requireHostControl, async (req: Request, res: Response) => {
  const name = req.params.name as string
  if (rejectName(name, res)) return

  // Stop
  await stopOwned(name)
  await hostProc.sleep(500)

  // Start
  let newPid = 0
  const svcDir = join(INSTALL_DIR, name)
  const envVars = readEnvFile(join(svcDir, '.env'))

  try {
    switch (name) {
      case 'worker': {
        // In Docker mode, use docker compose to restart the worker container
        if (existsSync(COMPOSE_FILE)) {
          try {
            compose(['up', '-d', '--force-recreate', 'worker'])
            logger.info({ service: name }, 'Worker restarted via docker compose')
          } catch (e: any) {
            logger.error({ service: name, error: e.message }, 'Docker compose restart failed')
          }
        } else {
          newPid = startDetached(name, 'python3', ['-m', 'src.worker'], workerEnv(envVars))
        }
        break
      }
      case 'temporal': {
        if (existsSync(COMPOSE_FILE)) compose(['up', '-d', '--force-recreate', 'temporal'])
        break
      }
      case 'ui': {
        newPid = startDetached(name, 'npm', ['start'], dropExecKeys(envVars))
        break
      }
    }
    if (newPid < 0) return res.status(409).json({ error: `${name} is still running` })
    logger.info({ service: name, pid: newPid }, 'Service restarted')
    res.json({ data: { service: name, status: 'restarted', pid: newPid } })
  } catch (err: any) {
    sendError(req, res, 500, `Failed to restart ${name}`, err)
  }
})

// POST /services/:name/upgrade — git pull + npm install + npm build + restart
router.post('/services/:name/upgrade', requireHostControl, async (req: Request, res: Response) => {
  const name = req.params.name as string
  if (!isKnownService(name)) {
    return res.status(404).json({ error: `Unknown service: ${name}` })
  }
  if (!['api', 'ui', 'worker'].includes(name)) {
    return res.status(400).json({ error: `Cannot upgrade service: ${name}` })
  }

  const svcDir = join(INSTALL_DIR, name)
  if (!existsSync(svcDir)) {
    return sendError(req, res, 404, `Service directory not found for ${name}`)
  }

  try {
    // Get current version before upgrade
    let oldVersion = ''
    const pkgPath = join(svcDir, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
        oldVersion = pkg.version || ''
      } catch { /* */ }
    }

    // Git pull
    logger.info({ service: name }, 'Upgrading: git pull')
    const pullOutput = execFileSync('git', ['pull'], { cwd: svcDir, encoding: 'utf-8', timeout: 30000 }).trim()
    const alreadyUpToDate = pullOutput.includes('Already up to date') || pullOutput.includes('Already up-to-date')

    if (alreadyUpToDate && !req.body?.force) {
      return res.json({
        data: {
          oldVersion,
          newVersion: oldVersion,
          updated: false,
          restarted: false,
          message: 'Already up to date'
        }
      })
    }

    // npm install (if package.json exists)
    if (existsSync(pkgPath)) {
      logger.info({ service: name }, 'Upgrading: npm install')
      execFileSync('npm', ['install', '--production'], { cwd: svcDir, timeout: 120000, stdio: 'pipe' })
    }

    // Build (if build script exists)
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
        if (pkg.scripts?.build) {
          logger.info({ service: name }, 'Upgrading: npm run build')
          execFileSync('npm', ['run', 'build'], { cwd: svcDir, timeout: 120000, stdio: 'pipe' })
        }
      } catch { /* */ }
    }

    // For python worker: pip install
    const reqFile = join(svcDir, 'requirements.txt')
    if (existsSync(reqFile)) {
      logger.info({ service: name }, 'Upgrading: pip install')
      execFileSync('pip3', ['install', '-r', 'requirements.txt'], { cwd: svcDir, timeout: 120000, stdio: 'pipe' })
    }

    // Get new version
    let newVersion = ''
    if (existsSync(pkgPath)) {
      try {
        // Re-read after pull
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
        newVersion = pkg.version || ''
      } catch { /* */ }
    }

    // Restart the service (skip for self if name is api — we'll handle that separately)
    let restarted = false
    if (name !== 'api') {
      await stopOwned(name)
      await hostProc.sleep(500)

      const envVars = readEnvFile(join(svcDir, '.env'))

      switch (name) {
        case 'worker': {
          restarted = startDetached(name, 'python3', ['-m', 'src.worker'], workerEnv(envVars)) > 0
          break
        }
        case 'ui': {
          restarted = startDetached(name, 'npm', ['start'], dropExecKeys(envVars)) > 0
          break
        }
      }
    } else {
      // For API: respond first, then restart self after a delay
      restarted = true
      setTimeout(() => {
        logger.info('API self-restart after upgrade')
        process.exit(0) // Let process manager (systemd/pm2) restart us
      }, 1000)
    }

    logger.info({ service: name, oldVersion, newVersion }, 'Upgrade complete')
    res.json({
      data: {
        oldVersion,
        newVersion,
        updated: true,
        restarted,
        message: `Upgraded ${name}${oldVersion && newVersion ? ` v${oldVersion} → v${newVersion}` : ''}`
      }
    })
  } catch (err: any) {
    sendError(req, res, 500, `Upgrade failed for ${name}`, err)
  }
})

// POST /services/:name/stop
router.post('/services/:name/stop', requireHostControl, async (req: Request, res: Response) => {
  const name = req.params.name as string
  if (rejectName(name, res)) return
  const { pid, stopped } = await stopOwned(name)
  if (pid > 0 && !stopped) return res.status(409).json({ error: `${name} did not stop (pid ${pid})` })
  if (pid > 0) {
    return res.json({ data: { service: name, status: 'stopped', pid } })
  }

  if (name === 'temporal') {
    if (existsSync(COMPOSE_FILE)) {
      try {
        compose(['stop', 'temporal'])
        return res.json({ data: { service: name, status: 'stopped' } })
      } catch { /* */ }
    }
  }

  res.json({ data: { service: name, status: 'not_found' } })
})

// POST /services/:name/start
router.post('/services/:name/start', requireHostControl, async (req: Request, res: Response) => {
  const name = req.params.name as string
  if (rejectName(name, res)) return
  // Same as restart but without the stop step
  const svcDir = join(INSTALL_DIR, name)
  const envVars = readEnvFile(join(svcDir, '.env'))
  let newPid = 0

  try {
    switch (name) {
      case 'worker': {
        newPid = startDetached(name, 'python3', ['-m', 'src.worker'], workerEnv(envVars)); break
      }
      case 'temporal': {
        if (existsSync(COMPOSE_FILE)) compose(['up', '-d', 'temporal'])
        break
      }
      case 'ui': {
        newPid = startDetached(name, 'npm', ['start'], dropExecKeys(envVars)); break
      }
    }
    if (newPid < 0) return res.status(409).json({ error: `${name} is already running` })
    res.json({ data: { service: name, status: 'started', pid: newPid } })
  } catch (err: any) {
    sendError(req, res, 500, `Failed to start ${name}`, err)
  }
})

export default router
