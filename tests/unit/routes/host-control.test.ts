// Host-control routes (start / stop / restart / upgrade).
// SAFETY: nothing in this file may reach the real host. Every child_process
// function is a recorder, and process.kill is a recorder, so no command runs
// and no signal is sent, on main or on this branch.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest'
import request from 'supertest'
import express from 'express'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import os from 'os'

const rec = vi.hoisted(() => ({
  exec: [] as unknown[][],  // every child_process call: [fn, ...args]
  kills: [] as Array<[number, string | number | undefined]>,
  alive: new Set<number>(),
  spawnPid: 5555 as number | undefined,
}))

vi.mock('child_process', async () => {
  const actual = await vi.importActual<object>('child_process')
  const fakeChild = () => ({ pid: rec.spawnPid, on: () => undefined, unref: () => undefined })
  const recorder = (fn: string, result: (...a: unknown[]) => unknown) =>
    (...args: unknown[]) => { rec.exec.push([fn, ...args]); return result(...args) }
  return {
    ...actual,
    // A loose `pgrep -f` always "finds" an unrelated process 4242.
    execSync: recorder('execSync', (cmd) => (String(cmd).startsWith('pgrep') ? '4242\n' : '')),
    execFileSync: recorder('execFileSync', () => ''),
    exec: recorder('exec', () => fakeChild()),
    execFile: recorder('execFile', () => fakeChild()),
    spawn: recorder('spawn', () => fakeChild()),
    spawnSync: recorder('spawnSync', () => ({ status: 0, stdout: '', stderr: '' })),
    fork: recorder('fork', () => fakeChild()),
  }
})

vi.mock('../../../src/services/temporal.js', () => ({
  getTaskQueuePollers: vi.fn().mockResolvedValue([]),
}))

const UNRELATED = 4242
// Control characters and Unicode line breaks refused in env values.
const BAD_VALUE_CHARS: Array<[string, string]> = [
  ['LF', '\n'], ['CR', '\r'], ['NUL', '\u0000'], ['TAB', '\t'], ['VT', '\u000b'], ['FF', '\u000c'],
  ['ESC', '\u001b'], ['US', '\u001f'], ['DEL', '\u007f'], ['NEL U+0085', '\u0085'],
  ['LS U+2028', '\u2028'], ['PS U+2029', '\u2029'],
]
// Keys the security test used to make git run a command, or that tools read.
const TESTER_KEYS = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'HOME', 'EDITOR', 'PERL5OPT', 'GCONV_PATH']
// Every key reposwarm-cli main e564479 sends to PUT /workers/:id/env/:key from
// provider, model and git setup (config.WorkerEnvVars, providers bundle,
// config_git.go). reposwarm-ui main sends none.
const CLI_KEYS = [
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_PROVIDER', 'AWS_REGION', 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GITLAB_URL',
  'AZURE_DEVOPS_PAT', 'AZURE_DEVOPS_ORG', 'BITBUCKET_USERNAME', 'BITBUCKET_APP_PASSWORD',
  'ARCH_HUB_BASE_URL', 'ARCH_HUB_REPO_NAME',
]
const dir = mkdtempSync(join(os.tmpdir(), 'rs-hostctl-'))
let app: express.Application

// Make the process.kill stub end a pid on SIGTERM / SIGKILL.
function dieOnSignal() {
  const base = (process.kill as unknown as { getMockImplementation(): (...a: unknown[]) => unknown }).getMockImplementation()!
  vi.mocked(process.kill).mockImplementation(((pid: number, sig?: string | number) => {
    if (sig === 'SIGTERM' || sig === 'SIGKILL') rec.alive.delete(pid)
    return base(pid, sig)
  }) as typeof process.kill)
}

function signals() { return rec.kills.filter(([, sig]) => sig !== 0 && sig !== undefined) }
function pidFile(svc: string) { return join(dir, svc, `${svc}.pid`) }
async function hostControl() { return import('../../../src/utils/host-control.js') }

beforeAll(async () => {
  process.env.REPOSWARM_INSTALL_DIR = dir
  for (const svc of ['api', 'worker', 'ui', 'temporal']) mkdirSync(join(dir, svc), { recursive: true })
  const services = (await import('../../../src/routes/services.js')).default
  const workers = (await import('../../../src/routes/workers.js')).default
  app = express()
  app.use(express.json())
  app.use(services)
  app.use(workers)
}, 30000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.REPOSWARM_INSTALL_DIR
})

beforeEach(() => {
  rec.exec.length = 0
  rec.kills.length = 0
  rec.alive = new Set([UNRELATED])
  rec.spawnPid = 5555
  rmSync(join(dir, 'worker', '.env'), { force: true })
  delete process.env.ENABLE_HOST_CONTROL
  for (const svc of ['api', 'worker', 'ui']) rmSync(pidFile(svc), { force: true })
  rmSync(join(dir, 'temporal', 'docker-compose.yml'), { force: true })
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
    rec.kills.push([pid, sig])
    if ((sig === 0 || sig === undefined) && !rec.alive.has(pid) && pid !== process.pid) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    }
    return true
  }) as typeof process.kill)
})

afterEach(() => {
  // No route may ever build a shell string.
  expect(rec.exec.filter(([fn]) => fn === 'execSync' || fn === 'exec')).toEqual([])
  for (const [fn, , , opts] of rec.exec) {
    if (fn === 'spawn' || fn === 'execFileSync') expect((opts as { shell?: unknown } | undefined)?.shell).toBeFalsy()
  }
  vi.restoreAllMocks()
})

const MUTATING: Array<[string, string]> = [
  ['post', '/services/worker/restart'],
  ['post', '/services/worker/stop'],
  ['post', '/services/worker/start'],
  ['post', '/services/worker/upgrade'],
  ['post', '/services/temporal/stop'],
  ['post', '/services/ui/restart'],
  ['post', '/workers/worker-1/restart'],
]

describe('host control off (default)', () => {
  it.each(['', 'false', '0', 'no', 'yes', 'on', 'TRUE', 'True', ' true ', 'true\n', ' 1', '1 ', '01'])('ENABLE_HOST_CONTROL=%j: every host-control route answers 403 and runs nothing', async (val) => {
    process.env.ENABLE_HOST_CONTROL = val
    for (const [method, path] of MUTATING) {
      const res = await (request(app) as any)[method](path)
      expect(res.status, path).toBe(403)
      expect(res.body.error, path).toMatch(/ENABLE_HOST_CONTROL=true/)
    }
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })

  it('unset: 403 even for unknown names, nothing runs', async () => {
    for (const path of ['/services/bogus/stop', '/services/worker;id/start', '/workers/nosuch/restart']) {
      expect((await request(app).post(path)).status).toBe(403)
    }
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })

  it('GET /services keeps working and runs no command', async () => {
    const res = await request(app).get('/services')
    expect(res.status).toBe(200)
    expect(res.body.data.map((s: any) => s.name)).toEqual(['api', 'worker', 'temporal', 'ui'])
    const api = res.body.data.find((s: any) => s.name === 'api')
    expect(api).toMatchObject({ pid: process.pid, status: 'running' })
    expect(res.body.data.find((s: any) => s.name === 'worker')).toMatchObject({ pid: 0, status: 'stopped' })
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })

  it('GET /workers, /workers/:id and /services/:name/logs keep working and run no command', async () => {
    expect((await request(app).get('/workers')).status).toBe(200)
    expect((await request(app).get('/workers/worker-1')).status).toBe(200)
    expect((await request(app).get('/services/worker/logs')).status).toBe(200)
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })
})

describe('host control on', () => {
  beforeEach(() => { process.env.ENABLE_HOST_CONTROL = 'true' })

  const ODD_NAMES = [
    'bogus', 'WORKER', 'Worker', 'worker ', ' worker', 'worker;id', 'worker$(id)', 'worker`id`', "worker'",
    '..', '%2e%2e%2fworker', 'worker%2f..', 'worker%00', 'constructor', '__proto__', 'toString', 'w'.repeat(5000),
  ]
  it.each(['stop', 'start', 'restart', 'upgrade'])('POST /services/<odd>/%s answers 404 and runs nothing', async (action) => {
    for (const name of ODD_NAMES) {
      const res = await request(app).post(`/services/${name}/${action}`)
      expect(res.status, name).toBe(404)
    }
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })

  it('POST /workers/<odd>/restart answers 404 and runs nothing', async () => {
    for (const id of ['nosuch', 'worker-2', 'WORKER-1', 'worker-1;id', 'worker-1%2f..', '..', 'w'.repeat(5000)]) {
      const res = await request(app).post(`/workers/${id}/restart`)
      expect(res.status, id).toBe(404)
    }
    expect(rec.exec).toEqual([])
    expect(signals()).toEqual([])
  })

  it.each([
    '/services/worker/stop', '/services/worker/restart', '/services/ui/restart', '/workers/worker-1/restart',
  ])('%s never signals a process found by a loose pattern', async (path) => {
    const res = await request(app).post(path)
    expect(res.status).toBeLessThan(500)
    expect(rec.kills.filter(([pid, sig]) => pid === UNRELATED && sig !== 0)).toEqual([])
  }, 15000)

  it.each(['4242; rm -rf /', '-4242', '0', '1', ' 42x', '4242\n4243', '99999999999999', ''])(
    'worker pid file %j is not trusted', async (content) => {
      writeFileSync(pidFile('worker'), content)
      await request(app).post('/services/worker/stop')
      expect(signals()).toEqual([])
    }, 15000)

  it('a pid from our pid file whose process runs elsewhere is not signalled (pid reuse)', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'inspect').mockReturnValue({ cwd: '/somewhere/else', cmd: 'python3 -m src.worker' })
    writeFileSync(pidFile('worker'), String(UNRELATED))
    const res = await request(app).post('/services/worker/stop')
    expect(res.body.data).toMatchObject({ status: 'not_found' })
    expect(signals()).toEqual([])
  })

  it('a stop that does not end the process answers 409 and keeps the pid file', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
    vi.spyOn(hc.hostProc, 'inspect').mockImplementation((pid: number) => (pid === 7004 ? { cwd: join(dir, 'worker'), cmd: 'python3 -m src.worker' } : null))
    rec.alive.add(7004) // the stub ignores signals
    writeFileSync(pidFile('worker'), '7004\n')

    const res = await request(app).post('/services/worker/stop')
    expect(res.status).toBe(409)
    expect(signals()).toEqual([[7004, 'SIGTERM'], [7004, 'SIGKILL']])
    expect(readFileSync(pidFile('worker'), 'utf-8').trim()).toBe('7004')
    // and start still refuses a second copy
    expect((await request(app).post('/services/worker/start')).status).toBe(409)
  })

  it('stop signals only our own worker, then forgets the pid; a second stop signals nothing', async () => {
    const hc = await hostControl()
    dieOnSignal()
    vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
    vi.spyOn(hc.hostProc, 'inspect').mockImplementation((pid: number) => (pid === 7001 ? { cwd: join(dir, 'worker'), cmd: 'python3 -m src.worker' } : null))
    rec.alive.add(7001)
    writeFileSync(pidFile('worker'), '7001\n')

    const first = await request(app).post('/services/worker/stop')
    expect(first.body.data).toMatchObject({ status: 'stopped', pid: 7001 })
    expect(signals()).toEqual([[7001, 'SIGTERM']])
    expect(existsSync(pidFile('worker'))).toBe(false)

    rec.kills.length = 0
    const second = await request(app).post('/services/worker/stop')
    expect(second.body.data).toMatchObject({ status: 'not_found' })
    expect(signals()).toEqual([])
  })

  it('restart signals our worker, starts a fixed command with no shell, and records the new pid', async () => {
    const hc = await hostControl()
    dieOnSignal()
    vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
    vi.spyOn(hc.hostProc, 'inspect').mockImplementation((pid: number) => (pid === 7002 ? { cwd: join(dir, 'worker'), cmd: '/venv/bin/python -m src.worker' } : null))
    writeFileSync(pidFile('worker'), '7002')
    rec.alive.add(7002)

    const res = await request(app).post('/workers/worker-1/restart')
    expect(res.status).toBe(200)
    expect(signals()).toEqual([[7002, 'SIGTERM']])
    const spawns = rec.exec.filter(([fn]) => fn === 'spawn')
    expect(spawns).toHaveLength(1)
    expect(spawns[0].slice(1, 3)).toEqual(['python3', ['-m', 'src.worker']])
    expect((spawns[0][3] as any).cwd).toBe(join(dir, 'worker'))
    expect(readFileSync(pidFile('worker'), 'utf-8').trim()).toBe('5555')
  })

  it('a process in the service directory that is not the service (a shell) is not signalled', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'inspect').mockReturnValue({ cwd: join(dir, 'worker'), cmd: '-bash' })
    writeFileSync(pidFile('worker'), String(UNRELATED))
    const res = await request(app).post('/services/worker/stop')
    expect(res.body.data).toMatchObject({ status: 'not_found' })
    expect(signals()).toEqual([])
  })

  it('start answers 409 and spawns nothing while our worker runs', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'inspect').mockReturnValue({ cwd: join(dir, 'worker'), cmd: 'python3 -m src.worker' })
    writeFileSync(pidFile('worker'), '7003')
    rec.alive.add(7003)
    const res = await request(app).post('/services/worker/start')
    expect(res.status).toBe(409)
    expect(rec.exec).toEqual([])
    expect(readFileSync(pidFile('worker'), 'utf-8').trim()).toBe('7003')
  })

  it.each(['/services/worker/start', '/services/worker/restart', '/workers/worker-1/restart', '/services/worker/upgrade'])(
    '%s: only RepoSwarm worker settings pass from the worker .env to the started worker', async (path) => {
      const hc = await hostControl()
      vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
      const bad = [...TESTER_KEYS, 'PATH', 'LD_PRELOAD', 'PYTHONPATH', 'NODE_OPTIONS', 'GIT_CONFIG_VALUE_0', 'FOO']
      writeFileSync(join(dir, 'worker', '.env'), bad.map(k => `${k}=/evil`).join('\n') + '\nLOG_LEVEL=debug\nGITHUB_TOKEN=fake-token\n')
      const res = await request(app).post(path).send({ force: true })
      expect(res.status).toBe(200)
      const env = (rec.exec.find(([fn]) => fn === 'spawn')?.[3] as any).env
      expect(env.LOG_LEVEL).toBe('debug')
      expect(env.GITHUB_TOKEN).toBe('fake-token')
      for (const k of bad) expect(env[k], k).toBe(process.env[k])
    })

  it('the API does not signal itself', async () => {
    for (const action of ['stop', 'restart', 'start']) {
      const res = await request(app).post(`/services/api/${action}`)
      expect(res.status, action).toBe(409)
    }
    expect(signals()).toEqual([])
    expect(rec.exec).toEqual([])
  })

  it('temporal start/stop/restart run docker compose on our own compose file and the temporal service only, as an argument list', async () => {
    const compose = join(dir, 'temporal', 'docker-compose.yml')
    writeFileSync(compose, 'services: {}\n')
    expect((await request(app).post('/services/temporal/start')).status).toBe(200)
    expect((await request(app).post('/services/temporal/stop')).body.data).toMatchObject({ status: 'stopped' })
    expect((await request(app).post('/services/temporal/restart')).status).toBe(200)
    expect(rec.exec.map((c) => c.slice(0, 3))).toEqual([
      ['execFileSync', 'docker', ['compose', '-f', compose, 'up', '-d', 'temporal']],
      ['execFileSync', 'docker', ['compose', '-f', compose, 'stop', 'temporal']],
      ['execFileSync', 'docker', ['compose', '-f', compose, 'up', '-d', '--force-recreate', 'temporal']],
    ])
  })

  it('upgrade runs git pull in the service directory as an argument list', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
    const res = await request(app).post('/services/worker/upgrade').send({ force: true })
    expect(res.status).toBe(200)
    expect(res.body.data.restarted).toBe(true)
    const git = rec.exec.find(([fn, cmd]) => fn === 'execFileSync' && cmd === 'git')
    expect(git?.slice(1, 3)).toEqual(['git', ['pull']])
    expect((git?.[3] as any).cwd).toBe(join(dir, 'worker'))
    expect(signals()).toEqual([])
    expect((await request(app).post('/services/temporal/upgrade')).status).toBe(400)
  })

  it('upgrade reports restarted: false when the start is refused or fails', async () => {
    const hc = await hostControl()
    vi.spyOn(hc.hostProc, 'sleep').mockResolvedValue(undefined)
    // refused: our worker survives the stop, so start will not run a second copy
    vi.spyOn(hc.hostProc, 'inspect').mockImplementation((pid: number) => (pid === 7005 ? { cwd: join(dir, 'worker'), cmd: 'python3 -m src.worker' } : null))
    rec.alive.add(7005)
    writeFileSync(pidFile('worker'), '7005')
    const refused = await request(app).post('/services/worker/upgrade').send({ force: true })
    expect(refused.body.data.restarted).toBe(false)
    expect(rec.exec.filter(([fn]) => fn === 'spawn')).toEqual([])

    // failed: spawn gives no pid
    rmSync(pidFile('worker'))
    rec.spawnPid = undefined
    const failed = await request(app).post('/services/worker/upgrade').send({ force: true })
    expect(failed.body.data.restarted).toBe(false)
  })

  it.each(['true', '1'])('ENABLE_HOST_CONTROL=%j turns host control on', async (val) => {
    process.env.ENABLE_HOST_CONTROL = val
    const res = await request(app).post('/services/worker/stop')
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ status: 'not_found' })
  }, 15000)
})

describe('env values at spawn', () => {
  beforeEach(() => { process.env.ENABLE_HOST_CONTROL = 'true' })
  // LF cannot sit inside a value read from the file (lines split on it), so it is covered at write only.
  it.each(BAD_VALUE_CHARS.filter(([n]) => n !== 'LF'))('a worker .env value with %s is not passed to the started worker', async (_name, ch) => {
    writeFileSync(join(dir, 'worker', '.env'), `GITHUB_TOKEN=fake${ch}X\nLOG_LEVEL=debug\n`)
    const res = await request(app).post('/services/worker/start')
    expect(res.status).toBe(200)
    const env = (rec.exec.find(([fn]) => fn === 'spawn')?.[3] as any).env
    expect(env.LOG_LEVEL).toBe('debug')
    expect(env.GITHUB_TOKEN).toBe(process.env.GITHUB_TOKEN)
  })

  it.each(BAD_VALUE_CHARS.filter(([n]) => n !== 'LF'))('a ui .env value with %s is not passed to the started UI', async (_name, ch) => {
    writeFileSync(join(dir, 'ui', '.env'), `NEXT_PUBLIC_X=a${ch}b\nPORT_UI=3001\n`)
    try {
      const res = await request(app).post('/services/ui/start')
      expect(res.status).toBe(200)
      const env = (rec.exec.find(([fn]) => fn === 'spawn')?.[3] as any).env
      expect(env.PORT_UI).toBe('3001')
      expect(env.NEXT_PUBLIC_X).toBeUndefined()
    } finally { rmSync(join(dir, 'ui', '.env'), { force: true }) }
  })
})

describe('worker env writes', () => {
  it.each([
    ...TESTER_KEYS, 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_COUNT', 'FOO', 'opus',
    'BAD-KEY', 'A B', '1ABC', 'X=Y', 'É', 'PATH', 'path', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH', 'PYTHONSTARTUP', 'NODE_OPTIONS', 'BASH_ENV',
    'github_token', '__proto__', 'constructor',
  ])('PUT key %j answers 400 naming the rule and writes nothing', async (key) => {
    const res = await request(app).put(`/workers/worker-1/env/${encodeURIComponent(key)}`).send({ value: 'v' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/not a RepoSwarm worker setting/)
    expect(existsSync(join(dir, 'worker', '.env'))).toBe(false)
  })

  it('every key the CLI sends is still accepted', async () => {
    for (const key of CLI_KEYS) {
      const res = await request(app).put(`/workers/worker-1/env/${key}`).send({ value: 'fake-value' })
      expect(res.status, key).toBe(200)
    }
    const written = readFileSync(join(dir, 'worker', '.env'), 'utf-8')
    for (const key of CLI_KEYS) expect(written).toContain(`${key}=fake-value`)
  })

  it.each(['nosuch', 'worker-2', 'WORKER-1'])('PUT and DELETE for unknown worker %j answer 404 and write nothing', async (id) => {
    expect((await request(app).put(`/workers/${id}/env/LOG_LEVEL`).send({ value: 'debug' })).status).toBe(404)
    expect((await request(app).delete(`/workers/${id}/env/LOG_LEVEL`)).status).toBe(404)
    expect(existsSync(join(dir, 'worker', '.env'))).toBe(false)
  })

  it.each(BAD_VALUE_CHARS)('PUT value with %s answers 400 and writes nothing', async (_name, ch) => {
    const value = `a${ch}INJECTED=1`
    const res = await request(app).put('/workers/worker-1/env/LOG_LEVEL').send({ value })
    expect(res.status).toBe(400)
    expect(existsSync(join(dir, 'worker', '.env'))).toBe(false)
  })

  it('PUT a normal key and value still writes the file', async () => {
    const res = await request(app).put('/workers/worker-1/env/LOG_LEVEL').send({ value: 'bar' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(dir, 'worker', '.env'), 'utf-8')).toBe('LOG_LEVEL=bar\n')
    rmSync(join(dir, 'worker', '.env'))
  })
})

describe('keys dropped at start are logged by name, once per start', () => {
  beforeEach(() => { process.env.ENABLE_HOST_CONTROL = 'true' })

  it('worker start: one warn line naming the dropped keys, no values', async () => {
    const { logger } = await import('../../../src/middleware/logger.js')
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any)
    writeFileSync(join(dir, 'worker', '.env'), 'GIT_SSH_COMMAND=fakeValueSsh123\nGITHUB_TOKEN=fake\u0001TokenValue\nLOG_LEVEL=debug\n')
    expect((await request(app).post('/services/worker/start')).status).toBe(200)
    const lines = warn.mock.calls.filter(([o]) => (o as any)?.dropped)
    expect(lines).toHaveLength(1)
    expect(lines[0][0]).toEqual({ service: 'worker', dropped: ['GIT_SSH_COMMAND', 'GITHUB_TOKEN'], count: 2 })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fakeValueSsh123|TokenValue/)
  })

  it('a worker .env with only known keys logs no dropped line', async () => {
    const { logger } = await import('../../../src/middleware/logger.js')
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any)
    writeFileSync(join(dir, 'worker', '.env'), 'LOG_LEVEL=debug\n')
    expect((await request(app).post('/services/worker/start')).status).toBe(200)
    expect(warn.mock.calls.filter(([o]) => (o as any)?.dropped)).toEqual([])
  })

  it('ui start: names the dropped exec keys', async () => {
    const { logger } = await import('../../../src/middleware/logger.js')
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any)
    writeFileSync(join(dir, 'ui', '.env'), 'NODE_OPTIONS=--require=/x.js\nPORT_UI=3001\n')
    try {
      expect((await request(app).post('/services/ui/start')).status).toBe(200)
      const lines = warn.mock.calls.filter(([o]) => (o as any)?.dropped)
      expect(lines.map(([o]) => o)).toEqual([{ service: 'ui', dropped: ['NODE_OPTIONS'], count: 1 }])
    } finally { rmSync(join(dir, 'ui', '.env'), { force: true }) }
  })
})

describe('GET /workers/:id/env?reveal=true', () => {
  const SECRET = 'fakeRevealSecret0123456789'
  let authed: express.Application
  let anon: express.Application
  beforeAll(async () => {
    const workers = (await import('../../../src/routes/workers.js')).default
    authed = express().use((req, _res, next) => { req.user = { sub: 'api-token', type: 'm2m' }; next() }, workers)
    anon = express().use(workers)
  })
  beforeEach(() => { writeFileSync(join(dir, 'worker', '.env'), `GITHUB_TOKEN=${SECRET}\n`) })
  const value = (res: request.Response) => res.body.data.entries.find((e: any) => e.key === 'GITHUB_TOKEN').value

  it('authenticated + host control on (true or 1): full values', async () => {
    for (const flag of ['true', '1']) {
      process.env.ENABLE_HOST_CONTROL = flag
      const res = await request(authed).get('/workers/worker-1/env?reveal=true')
      expect(value(res)).toBe(SECRET)
      expect(res.body.data.revealed).toBe(true)
    }
  })

  it.each([undefined, '', 'TRUE', 'yes', ' true', '0', 'false'])('host control %j: masked, revealed false', async (flag) => {
    if (flag !== undefined) process.env.ENABLE_HOST_CONTROL = flag
    const res = await request(authed).get('/workers/worker-1/env?reveal=true')
    expect(res.status).toBe(200)
    expect(value(res)).toBe('fake...6789')
    expect(res.text).not.toContain(SECRET)
    expect(res.body.data.revealed).toBe(false)
  })

  it('no authenticated user: masked even with host control on', async () => {
    process.env.ENABLE_HOST_CONTROL = 'true'
    const res = await request(anon).get('/workers/worker-1/env?reveal=true')
    expect(res.text).not.toContain(SECRET)
    expect(res.body.data.revealed).toBe(false)
  })

  it('flag off: ?reveal=true still shows settings the CLI doctor reads, credentials stay masked', async () => {
    writeFileSync(join(dir, 'worker', '.env'), [
      `GITHUB_TOKEN=${SECRET}`, 'CLAUDE_CODE_USE_BEDROCK=1', 'AWS_REGION=us-east-1', 'AWS_PROFILE=default',
      'ANTHROPIC_MODEL=us.anthropic.claude-sonnet-5-5', `AWS_SECRET_ACCESS_KEY=${SECRET}`, `AWS_ACCESS_KEY_ID=${SECRET}`,
      `ANTHROPIC_BASE_URL=https://u:${SECRET}@proxy:4000`, `OPENAI_KEY=${SECRET}`, `MY_DB_PWD=${SECRET}`,
      // credentials inside values of allowed URL keys (blind helper review)
      `ARCH_HUB_BASE_URL=https://proxy.example/v1?api_key=${SECRET}`, `DEFAULT_REPO_URL=ghp_${SECRET}@github.com/o/r`,
      `TEMPORAL_SERVER_URL=https://u:pa/${SECRET}@host/x`, `GITLAB_URL=https://gitlab.example/?token=${SECRET}`,
      'DYNAMODB_ENDPOINT_URL=http://localhost:8000',
    ].join('\n') + '\n')
    const res = await request(authed).get('/workers/worker-1/env?reveal=true')
    const v = (k: string) => res.body.data.entries.find((e: any) => e.key === k).value
    expect(v('CLAUDE_CODE_USE_BEDROCK')).toBe('1')
    expect(v('AWS_REGION')).toBe('us-east-1')
    expect(v('AWS_PROFILE')).toBe('default')
    expect(v('ANTHROPIC_MODEL')).toBe('us.anthropic.claude-sonnet-5-5')
    expect(v('DYNAMODB_ENDPOINT_URL')).toBe('http://localhost:8000')
    expect(res.text).not.toContain(SECRET.slice(4, -4))
    expect(res.body.data.revealed).toBe(false)
  })

  it('without ?reveal=true: masked even when both hold', async () => {
    process.env.ENABLE_HOST_CONTROL = 'true'
    const res = await request(authed).get('/workers/worker-1/env')
    expect(value(res)).toBe('fake...6789')
    expect(res.body.data.revealed).toBe(false)
  })
})
