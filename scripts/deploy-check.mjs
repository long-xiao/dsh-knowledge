#!/usr/bin/env node
/**
 * dsh-knowledge deployment check (isolated profile).
 *
 * Verifies, without touching the real ~/.dsh, that this package installs into an
 * isolated DSH profile and that its tools are actually visible at runtime:
 *
 *   1. Create/reset an isolated DSH profile under DSH_HOME (default
 *      <workspace>/.dsh-verify2) from the shipped "web" template.
 *   2. Install this package with
 *          dsh plugin --profile <name> add link:<projectRoot>
 *      (pnpm local link; no registry work, no npm cache needed).
 *   3. Run 'dsh <name> --dump-config' and assert a dsh-knowledge row exists.
 *   4. Boot 'dsh <name> --port 0 --no-open' in the background, parse the
 *      printed URL + token, authenticate with the token-derived cookie, and
 *      GET /plugins/dsh-knowledge/self-check.
 *   5. Report PASS / DEGRADED / FAIL with the plugin-activation lines from the
 *      server log, and always tear the server tree down.
 *
 * Modes
 *   --mode=link     (default) the prescribed install: profile node_modules.
 *                   NOTE: Node will not type-strip .ts files resolved under
 *                   node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING),
 *                   so a no-build .ts plugin cannot activate this way today.
 *   --mode=overlay  skip 'plugin add'; boot with a --patch overlay that loads
 *                   the plugin straight from its source tree (bypasses the
 *                   node_modules limit). Practical way to verify tools while
 *                   the package has no build step.
 *   --url=<url>     skip steps 1-4 and probe an already-running server URL
 *                   (auth + self-check only). Useful in CI / unit contexts that
 *                   cannot spawn dsh themselves.
 *
 * Idempotent / repeatable: the profile is re-created from the template every
 * run; 'pnpm add link:' is a no-op when present; a random port avoids
 * collisions. Logs land under DSH_HOME.
 *
 * Usage
 *   node scripts/deploy-check.mjs
 *   node scripts/deploy-check.mjs --mode=overlay
 *   node scripts/deploy-check.mjs --url "http://127.0.0.1:12345/?token=..."
 *   node scripts/deploy-check.mjs --dsh-home D:/AI/PKE/.dsh-verify2 --profile verify
 *   node scripts/deploy-check.mjs --help
 *
 * Exit codes: 0 PASS, 1 FAIL, 2 DEGRADED (plugin not activated / route 404),
 *             3 ENV-BLOCKED (cannot spawn dsh from here; run in a normal shell).
 *
 * Node built-ins only. ESM. Node >= 22.19 / 24.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')
const WORKSPACE = resolve(PROJECT_ROOT, '..')

function parseArgs(argv) {
  const cfg = {
    dshHome: process.env.DSH_VERIFY_HOME || join(WORKSPACE, '.dsh-verify2'),
    profile: 'verify',
    mode: 'link',
    dshBin: process.env.DSH_BIN || 'dsh',
    port: '0',
    bootTimeoutMs: 90000,
    stepTimeoutMs: 180000,
    selfCheckPath: '/plugins/dsh-knowledge/self-check',
    expectedTools: ['knowledge_recall', 'knowledge_read', 'knowledge_remember'],
    url: '',
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error('missing value for ' + a); return v }
    if (a === '--help' || a === '-h') cfg.help = true
    else if (a === '--mode') cfg.mode = next()
    else if (a.startsWith('--mode=')) cfg.mode = a.slice(7)
    else if (a === '--dsh-home') cfg.dshHome = next()
    else if (a.startsWith('--dsh-home=')) cfg.dshHome = a.slice(11)
    else if (a === '--profile') cfg.profile = next()
    else if (a.startsWith('--profile=')) cfg.profile = a.slice(10)
    else if (a === '--dsh-bin') cfg.dshBin = next()
    else if (a.startsWith('--dsh-bin=')) cfg.dshBin = a.slice(10)
    else if (a === '--port') cfg.port = next()
    else if (a.startsWith('--port=')) cfg.port = a.slice(7)
    else if (a === '--url') cfg.url = next()
    else if (a.startsWith('--url=')) cfg.url = a.slice(6)
    else if (a === '--timeout') cfg.bootTimeoutMs = Number(next()) || cfg.bootTimeoutMs
    else if (a.startsWith('--timeout=')) cfg.bootTimeoutMs = Number(a.slice(10)) || cfg.bootTimeoutMs
    else throw new Error('unknown argument: ' + a)
  }
  return cfg
}

const nowIso = () => new Date().toISOString().replace('T', ' ').replace('Z', 'Z')
const log = (m) => console.log('[' + nowIso() + '] ' + m)
const warn = (m) => console.log('[' + nowIso() + '] WARN ' + m)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function quote(s) {
  return /[\s"]/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : String(s)
}
function commandLine(bin, args) {
  return [bin, ...args].map(quote).join(' ')
}

function manualPlan(cfg) {
  const spec = 'link:' + PROJECT_ROOT.replace(/\\/g, '/')
  return [
    'set DSH_HOME=' + cfg.dshHome.replace(/\//g, '\\'),
    cfg.dshBin + ' ' + cfg.profile + ' --from-default-profile web --dump-config',
    cfg.dshBin + ' plugin --profile ' + cfg.profile + ' add ' + spec,
    cfg.dshBin + ' ' + cfg.profile + ' --dump-config | findstr /i dsh-knowledge',
    cfg.dshBin + ' ' + cfg.profile + ' --port 0 --no-open   (watch for "dsh web: http://...?token=...")',
  ]
}

/** Run a short-lived dsh invocation. Throws an EPERM-coded error if spawn is blocked. */
function runDsh(cfg, args, label) {
  const cmd = commandLine(cfg.dshBin, args)
  log('run ' + (label || '') + ': ' + cmd)
  const res = spawnSync(cmd, {
    shell: true,
    env: { ...process.env, DSH_HOME: cfg.dshHome },
    encoding: 'utf8',
    timeout: cfg.stepTimeoutMs,
    windowsHide: true,
  })
  if (res.error) {
    const e = new Error('failed to run dsh: ' + res.error.message)
    e.code = res.error.code || 'SPAWN'
    throw e
  }
  if (res.stdout) for (const line of res.stdout.trim().split(/\r?\n/)) log('  | ' + line)
  if (res.stderr && res.stderr.trim()) for (const line of res.stderr.trim().split(/\r?\n/)) log('  ! ' + line)
  if (typeof res.status === 'number' && res.status !== 0) warn(label + ' exited with ' + res.status)
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

/** Spawn dsh detached-ish and resolve when the process really starts. */
function spawnDsh(cfg, args, fd) {
  const cmd = commandLine(cfg.dshBin, args)
  log('spawn (bg): ' + cmd)
  return new Promise((res, rej) => {
    let settled = false
    let child
    try {
      child = spawn(cmd, {
        shell: true,
        env: { ...process.env, DSH_HOME: cfg.dshHome },
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      })
    } catch (e) {
      e.code = e.code || 'SPAWN'
      rej(e)
      return
    }
    child.once('error', (e) => { if (!settled) { settled = true; rej(e) } })
    child.once('spawn', () => { if (!settled) { settled = true; res(child) } })
  })
}

/** Kill a process and its whole child tree (Electron spawns helpers). */
function killTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true })
      if (r.error) warn('taskkill blocked: ' + r.error.code)
      else if (r.status !== 0 && r.stderr) warn('taskkill: ' + r.stderr.trim())
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { process.kill(pid, 'SIGKILL') }
    }
  } catch (e) {
    warn('killTree(' + pid + ') failed: ' + e.message)
  }
}

function readSafe(p) {
  try { return existsSync(p) ? readFileSync(p, 'utf8') : '' } catch { return '' }
}

/** Pull the plugin's own diagnostic lines out of a server log. */
function pluginDiagnostics(logText) {
  const lines = logText.split(/\r?\n/)
  const relevant = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (/dsh-knowledge|did not activate|failed to import|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|JsonSchemaError/.test(l)) {
      relevant.push(l.trim())
    }
  }
  return {
    lines: relevant.slice(0, 40),
    importBlocked: /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/.test(logText),
    notActivated: /(entry did not activate|did not activate)/i.test(logText),
    importFailed: /failed to import/i.test(logText),
  }
}

/** Authenticate with ?token= and return the Set-Cookie header to replay. */
async function authCookie(baseUrl, token) {
  const root = new URL('/?token=' + encodeURIComponent(token || ''), baseUrl)
  const res = await fetch(root.toString(), { redirect: 'manual' })
  let cookies = []
  if (typeof res.headers.getSetCookie === 'function') cookies = res.headers.getSetCookie()
  else if (res.headers.get('set-cookie')) cookies = [res.headers.get('set-cookie')]
  const cookie = cookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ')
  await res.text().catch(() => {})
  return { cookie, status: res.status, location: res.headers.get('location') || '' }
}

/** Auth + GET self-check for a running server URL. Fills result and returns status string. */
async function probeServer(cfg, url, result, diag) {
  log('--- probe: auth + GET ' + cfg.selfCheckPath + ' ---')
  const u = new URL(url)
  const token = u.searchParams.get('token') || ''
  const auth = await authCookie(u.origin, token)
  log('auth: root status=' + auth.status + ' cookie=' + (auth.cookie ? auth.cookie.split('=')[0] + '=<set>' : '<none>'))
  const checkUrl = new URL(cfg.selfCheckPath, u.origin)
  const res = await fetch(checkUrl.toString(), {
    redirect: 'manual',
    headers: auth.cookie ? { cookie: auth.cookie } : {},
  })
  const body = await res.text().catch(() => '')
  result.selfCheck = { status: res.status, body: body.slice(0, 2000) }
  log('self-check status: ' + res.status)
  if (body) log('self-check body: ' + body.slice(0, 800))

  const toolsSeen = (() => {
    try { const j = JSON.parse(body); return Array.isArray(j.tools) ? j.tools : [] } catch { return [] }
  })()
  const toolsOk = cfg.expectedTools.every((t) => toolsSeen.includes(t))

  if (res.status === 200 && toolsOk) {
    result.ok = true
    result.notes.push('self-check 200 and all expected tools present')
    return 'PASS'
  }
  if (res.status === 404) {
    if (diag && diag.importBlocked) {
      result.notes.push('plugin failed to import: .ts resolved under node_modules cannot be type-stripped by Node')
      result.notes.push('self-check route missing, needs implementation/activation')
    } else if (diag && (diag.importFailed || diag.notActivated)) {
      result.notes.push('plugin failed to activate (see pluginDiagnostics)')
      result.notes.push('self-check route missing, needs implementation/activation')
    } else {
      result.notes.push('self-check route missing, needs implementation')
    }
    return 'DEGRADED'
  }
  if (res.status === 200 && !toolsOk) {
    result.notes.push('self-check 200 but expected tools not all present (saw: ' + toolsSeen.join(',') + ')')
    return 'FAIL'
  }
  result.notes.push('unexpected self-check status ' + res.status)
  return 'FAIL'
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2))
  if (cfg.help) {
    console.log('dsh-knowledge deployment check\n\n' +
      '  node scripts/deploy-check.mjs [options]\n\n' +
      '  --mode=link|overlay   install mode (default link)\n' +
      '  --url=<url>           probe an already-running server (skip install/boot)\n' +
      '  --dsh-home=<dir>      isolated DSH_HOME (default <workspace>/.dsh-verify2)\n' +
      '  --profile=<name>      profile name (default verify)\n' +
      '  --dsh-bin=<bin>       dsh executable (default dsh on PATH)\n' +
      '  --port=<port>         web port (default 0 = OS-assigned)\n' +
      '  --timeout=<ms>        boot wait budget (default 90000)\n')
    return 0
  }
  if (cfg.mode !== 'link' && cfg.mode !== 'overlay') throw new Error('--mode must be link or overlay')
  if (['web', 'base', 'tui', 'headless', 'rescue'].includes(cfg.profile)) {
    throw new Error('refusing to use shipped profile name "' + cfg.profile + '"; pick a custom name')
  }

  const result = {
    ok: false,
    status: 'FAIL',
    startedAt: nowIso(),
    projectRoot: PROJECT_ROOT,
    dshHome: cfg.dshHome,
    profile: cfg.profile,
    mode: cfg.url ? 'url' : cfg.mode,
    steps: {},
    pluginDiagnostics: [],
    selfCheck: null,
    notes: [],
  }

  if (!cfg.url) {
    mkdirSync(cfg.dshHome, { recursive: true })
    log('project: ' + PROJECT_ROOT)
    log('DSH_HOME (isolated): ' + cfg.dshHome)
    log('profile: ' + cfg.profile + '  mode: ' + cfg.mode)
  } else {
    log('probe-only mode against ' + cfg.url)
  }

  let child = null
  let logPath = ''
  try {
    let diag = null

    if (cfg.url) {
      // Probe-only: skip install/boot entirely.
      result.steps.boot = { ok: true, url: cfg.url, external: true }
    } else {
      // ---- Step 1: create/reset isolated profile from the shipped web template.
      log('--- step 1: create isolated profile from template ---')
      const create = runDsh(cfg, [cfg.profile, '--from-default-profile', 'web', '--dump-config'], 'create-profile')
      result.steps.createProfile = { ok: create.status === 0, exit: create.status }
      if (create.status !== 0) throw new Error('profile creation failed (exit ' + create.status + ')')

      const pluginSpec = 'link:' + PROJECT_ROOT.replace(/\\/g, '/')
      const overlayPath = join(cfg.dshHome, 'deploy-check-overlay.yml')

      if (cfg.mode === 'link') {
        // ---- Step 2: install the plugin by local pnpm link.
        log('--- step 2: dsh plugin add ' + pluginSpec + ' ---')
        const add = runDsh(cfg, ['plugin', '--profile', cfg.profile, 'add', pluginSpec], 'plugin-add')
        result.steps.pluginAdd = { ok: add.status === 0, exit: add.status, spec: pluginSpec }
        if (add.status !== 0) throw new Error('dsh plugin add failed (exit ' + add.status + ')')
      } else {
        log('--- step 2: write source-path overlay (mode=overlay) ---')
        writeFileSync(overlayPath,
          '# deploy-check overlay: load the no-build TS plugin from its source tree\n' +
          '- insert:\n' +
          '    - id: dsh-knowledge\n' +
          "      name: '../dsh-knowledge/src/index.ts'\n")
        result.steps.pluginAdd = { ok: true, exit: 0, mode: 'overlay', overlay: overlayPath }
        log('overlay written: ' + overlayPath)
      }

      // ---- Step 3: confirm the dsh-knowledge row is in the composed config.
      log('--- step 3: assert dsh-knowledge row in --dump-config ---')
      const dumpArgs = cfg.mode === 'overlay'
        ? [cfg.profile, '--patch', overlayPath, '--dump-config']
        : [cfg.profile, '--dump-config']
      const dump = runDsh(cfg, dumpArgs, 'dump-config')
      const hasId = /(^|\n)\s*-\s*id:\s*dsh-knowledge\b/.test(dump.stdout)
      const hasName = /name:\s*'?(@local\/dsh-knowledge|file:[^\n]*dsh-knowledge\/src\/index\.ts)'?/.test(dump.stdout)
      result.steps.dumpConfig = { ok: hasId && hasName, hasId, hasName }
      log('dsh-knowledge row present: id=' + hasId + ' name=' + hasName)
      if (!(hasId && hasName)) throw new Error('dsh-knowledge row missing from --dump-config')

      // ---- Step 4: boot the web profile and capture URL + token.
      log('--- step 4: boot dsh ' + cfg.profile + ' --port ' + cfg.port + ' --no-open ---')
      logPath = join(cfg.dshHome, 'deploy-check-' + cfg.profile + '-' + Date.now() + '.log')
      result.logPath = logPath
      const bootArgs = cfg.mode === 'overlay'
        ? [cfg.profile, '--patch', overlayPath, '--port', cfg.port, '--no-open']
        : [cfg.profile, '--port', cfg.port, '--no-open']
      const fd = openSync(logPath, 'w')
      try {
        child = await spawnDsh(cfg, bootArgs, fd)
      } finally {
        closeSync(fd)
      }
      result.steps.boot = { ok: false, pid: child.pid }

      const deadline = Date.now() + cfg.bootTimeoutMs
      let url = ''
      while (Date.now() < deadline) {
        const text = readSafe(logPath)
        const m = text.match(/dsh web:\s*(https?:\/\/[^\s]+)/)
        if (m) { url = m[1]; break }
        if (child.exitCode !== null && child.exitCode !== undefined) {
          warn('server process exited early (code ' + child.exitCode + ')')
          break
        }
        await sleep(400)
      }

      const bootLog = readSafe(logPath)
      diag = pluginDiagnostics(bootLog)
      result.pluginDiagnostics = diag.lines
      if (!url) {
        result.steps.boot.error = 'no "dsh web:" URL within ' + cfg.bootTimeoutMs + 'ms'
        throw new Error('server did not print a URL in time (see ' + logPath + ')')
      }
      log('server URL: ' + url)
      result.steps.boot.ok = true
      result.steps.boot.url = url
      if (diag.importBlocked) warn('plugin import blocked: ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING')
      if (diag.notActivated) warn('plugin entry did not activate (see diagnostics)')
      result.status = await probeServer(cfg, url, result, diag)
    }

    if (cfg.url) {
      result.status = await probeServer(cfg, cfg.url, result, null)
    }
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EINVAL' || e.code === 'SPAWN')) {
      result.status = 'ENV_BLOCKED'
      result.notes.push('cannot create a subprocess from this Node process (' + e.code + ': ' + e.message + ').')
      result.notes.push('Run deploy-check.mjs from a normal terminal, or probe a running server with --url.')
    } else {
      result.status = result.ok ? 'PASS' : 'FAIL'
      result.notes.push('ERROR: ' + e.message)
      warn('ERROR: ' + e.message)
    }
  } finally {
    if (child && child.pid) {
      log('--- cleanup: kill server tree pid ' + child.pid + ' ---')
      killTree(child.pid)
      await sleep(500)
    }
    result.finishedAt = nowIso()
    result.logPath = logPath || result.logPath
  }

  console.log('\n================ deploy-check summary ================')
  console.log(JSON.stringify(result, null, 2))
  if (result.pluginDiagnostics && result.pluginDiagnostics.length) {
    console.log('--------------- plugin diagnostics ----------------')
    for (const l of result.pluginDiagnostics) console.log('  ' + l)
  }
  if (result.status === 'ENV_BLOCKED') {
    console.log('--------------- run these manually ----------------')
    for (const line of manualPlan(cfg)) console.log('  ' + line)
  }
  console.log('======================================================\n')
  log('RESULT: ' + result.status)
  return result.status === 'PASS' ? 0 : result.status === 'DEGRADED' ? 2 : result.status === 'ENV_BLOCKED' ? 3 : 1
}

const code = await main()
process.exitCode = code
