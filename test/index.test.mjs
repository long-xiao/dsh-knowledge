/**
 * Index-layer integration tests for src/library.ts + src/lock.ts:
 *
 *   1. four-state incremental builds (add / unchanged / changed / remove)
 *   2. cross-process build locking — concurrent ensureLibrary() calls on the
 *      same packRoot serialize, never read a half-written pack, never throw
 *   3. lock timeout produces a clear LockTimeoutError; a stale lock is preempted
 *   4. self-healing — a corrupt kb.sqlite / missing references / build_state vs
 *      artifact disagreement triggers a full rebuild with no broken leftovers
 *   5. project-library scan is NARROW (D:/AI/PKE acceptance: .trellis + docs +
 *      loose root *.md, not the whole repository)
 *
 * Pure local run — Node 24 strips the TypeScript types, no build step, no DSH
 * host:  node test/index.test.mjs    (KEEP_TMP=1 keeps the temp workspace)
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { checkPackHealth, defaultLibraries, ensureLibrary, scanDocuments } from '../src/library.ts'
import { acquireLock, lockAgeMs, lockPathForPack, parentLockPathForPack, readLockInfo, releaseLock } from '../src/lock.ts'
import { runQuery } from '../src/query.ts'

const here = dirname(fileURLToPath(import.meta.url))
const srcDir = resolve(here, '..', 'src')
const libraryUrl = pathToFileURL(join(srcDir, 'library.ts')).href
const root = mkdtempSync(join(tmpdir(), 'dsh-kb-index-test-'))
const KEEP_TMP = process.env.KEEP_TMP === '1'
let passed = 0
const failures = []

class SkipTest extends Error {}
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + name)
  } catch (error) {
    if (error instanceof SkipTest) {
      skipped += 1
      console.log('SKIP  ' + name + ' (' + error.message + ')')
      return
    }
    failures.push(name + ': ' + (error && error.message ? error.message : String(error)))
    console.log('FAIL  ' + name + '\n      ' + (error && error.message ? error.message : String(error)))
  }
}

// Some sandboxes forbid child processes (spawn EPERM). The cross-process
// checks then report SKIP instead of a false failure; the in-process
// 'foreign holder' checks below exercise the very same O_EXCL lock files.
const canSpawn = (() => {
  try {
    const probe = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 10_000 })
    return probe.status === 0 && !probe.error
  } catch {
    return false
  }
})()
let skipped = 0
function skip(why) {
  throw new SkipTest(why)
}

function writeDoc(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

const A_MD = '# 混凝土结构设计规范\n\n本规范规定了混凝土结构设计的基本原则。\n钢筋混凝土构件应满足承载力与耐久性要求。\n'
const B_MD = '# 钢结构设计标准\n\n钢结构构件的连接方式与稳定性验算要求。\n焊缝质量等级应符合规范规定。\n'
const C_MD = '# 建筑抗震设计规范\n\n抗震设防烈度与地震作用的计算方法。\n结构抗震验算应采用两阶段设计方法。\n'

function writeDocs(docRoot) {
  writeDoc(join(docRoot, 'a.md'), A_MD)
  writeDoc(join(docRoot, 'b.md'), B_MD)
  writeDoc(join(docRoot, 'c.md'), C_MD)
}

function scratch(name) {
  const docRoot = join(root, 'src-' + name)
  mkdirSync(docRoot, { recursive: true })
  return { docRoot, cfg: { id: 'project', roots: [docRoot], files: [], packRoot: join(root, 'packs', name) } }
}

/** Every lock artifact associated with a pack (inside it and beside it). */
function lockArtifacts(packRoot) {
  const found = []
  if (existsSync(join(packRoot, '.build.lock'))) found.push(join(packRoot, '.build.lock'))
  try {
    for (const name of readdirSync(dirname(packRoot))) {
      if (name.includes('build.lock')) found.push(join(dirname(packRoot), name))
    }
  } catch {
    // parent dir gone — nothing to find
  }
  return found
}

function manifestIds(packRoot) {
  return JSON.parse(readFileSync(join(packRoot, 'manifest.json'), 'utf8')).docs.map((d) => d.doc_id).sort()
}

// ── a child-process worker that calls the real ensureLibrary ────────────────
const workerPath = join(root, 'worker.mjs')
writeFileSync(workerPath, [
  'import { ensureLibrary } from ' + JSON.stringify(libraryUrl),
  'const [packRoot, docRoot] = process.argv.slice(2)',
  "const cfg = { id: 'project', roots: [docRoot], files: [], packRoot }",
  'try {',
  '  const r = await ensureLibrary(cfg)',
  '  console.log(JSON.stringify({ ok: true, docCount: r.docCount, stats: r.stats, rebuilt: r.rebuilt }))',
  '} catch (error) {',
  '  console.log(JSON.stringify({ ok: false, name: error.name, message: error.message }))',
  '  process.exitCode = 3',
  '}',
].join('\n') + '\n', 'utf8')

function runWorker(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [workerPath, ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => {
      let parsed = null
      try {
        parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop())
      } catch {
        parsed = null
      }
      done({ code, out, err, parsed })
    })
  })
}

// ── 1. lock primitives ──────────────────────────────────────────────────────
await check('lock: O_EXCL marker carries pid+timestamp; a foreign token cannot release it', async () => {
  const dir = join(root, 'locks')
  mkdirSync(dir, { recursive: true })
  const lockPath = join(dir, '.build.lock')
  const handle = await acquireLock(lockPath)
  assert.equal(existsSync(lockPath), true, 'lock file must exist while held')
  const info = await readLockInfo(lockPath)
  assert.equal(info.pid, process.pid, 'lock must record the owner pid')
  assert.ok(Number.isFinite(Date.parse(info.createdAt)), 'lock must record an ISO timestamp')

  // A second acquire while held must wait for the budget and then fail clearly.
  const startedAt = Date.now()
  await assert.rejects(
    () => acquireLock(lockPath, { timeoutMs: 400, initialBackoffMs: 20, maxBackoffMs: 100 }),
    (error) => {
      assert.equal(error.name, 'LockTimeoutError')
      assert.ok(error.message.includes(lockPath), 'must name the lock path: ' + error.message)
      assert.equal(error.holder.pid, process.pid)
      return true
    },
  )
  assert.ok(Date.now() - startedAt >= 300, 'must wait for the budget before failing')

  // A release with someone else's token must not delete our lock.
  await releaseLock(lockPath, { pid: 1, createdAt: new Date().toISOString(), token: 'not-ours' })
  assert.equal(existsSync(lockPath), true, 'release must not delete a lock owned by someone else')
  await handle.release()
  assert.equal(existsSync(lockPath), false, 'release must remove our own lock')
})

await check('lock: a lock older than the stale timeout is preempted', async () => {
  const lockPath = join(root, 'locks', 'stale.build.lock')
  writeFileSync(lockPath, JSON.stringify({
    pid: 424242,
    createdAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    token: 'abandoned',
  }), 'utf8')
  const age = await lockAgeMs(lockPath)
  assert.ok(age >= 14 * 60 * 1000, 'age must be derived from the recorded timestamp, got ' + age)
  const handle = await acquireLock(lockPath, { staleMs: 60_000, timeoutMs: 2_000 })
  const info = await readLockInfo(lockPath)
  assert.equal(info.token, handle.info.token, 'the preemptor must own the lock')
  assert.equal(info.pid, process.pid)
  await handle.release()
  assert.equal(existsSync(lockPath), false)
})

// ── 2. four-state ───────────────────────────────────────────────────────────
await check('four-state: add / unchanged / changed / converged / added / removed', async () => {
  const s = scratch('fourstate')
  writeDocs(s.docRoot)

  const first = await ensureLibrary(s.cfg)
  assert.equal(first.docCount, 3)
  assert.equal(first.rebuilt, true)
  assert.deepEqual(first.stats, { added: 3, changed: 0, unchanged: 0, removed: 0, failed: 0 })

  const second = await ensureLibrary(s.cfg)
  assert.equal(second.rebuilt, false)
  assert.deepEqual(second.stats, { added: 0, changed: 0, unchanged: 3, removed: 0, failed: 0 })

  writeDoc(join(s.docRoot, 'a.md'), A_MD + '混凝土保护层厚度应按环境类别确定。\n')
  const third = await ensureLibrary(s.cfg)
  assert.deepEqual(third.stats, { added: 0, changed: 1, unchanged: 2, removed: 0, failed: 0 })

  // A changed document must settle on the next run (no fingerprint churn).
  const fourth = await ensureLibrary(s.cfg)
  assert.deepEqual(fourth.stats, { added: 0, changed: 0, unchanged: 3, removed: 0, failed: 0 })
  assert.equal(fourth.rebuilt, false)

  writeDoc(join(s.docRoot, 'd.md'), '# 新增文档\n\n新增内容。\n')
  const fifth = await ensureLibrary(s.cfg)
  assert.equal(fifth.docCount, 4)
  assert.deepEqual(fifth.stats, { added: 1, changed: 0, unchanged: 3, removed: 0, failed: 0 })

  rmSync(join(s.docRoot, 'd.md'))
  const sixth = await ensureLibrary(s.cfg)
  assert.equal(sixth.docCount, 3)
  assert.deepEqual(sixth.stats, { added: 0, changed: 0, unchanged: 3, removed: 1, failed: 0 })
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0, 'no lock file may survive a completed call')
})

// ── 3. concurrency ──────────────────────────────────────────────────────────
await check('concurrent in-process ensureLibrary calls serialize on one pack', async () => {
  const s = scratch('inproc')
  writeDocs(s.docRoot)
  const results = await Promise.all([ensureLibrary(s.cfg), ensureLibrary(s.cfg), ensureLibrary(s.cfg)])
  for (const result of results) assert.equal(result.docCount, 3)
  const builders = results.filter((r) => r.stats.added === 3)
  assert.equal(builders.length, 1, 'exactly one caller must build; got ' + JSON.stringify(results.map((r) => r.stats)))
  for (const result of results.filter((r) => r.stats.added !== 3)) {
    assert.equal(result.stats.unchanged, 3, 'waiters must see the finished pack as unchanged: ' + JSON.stringify(result.stats))
    assert.equal(result.stats.failed, 0)
  }
  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true)
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
})

await check('two processes building the same pack serialize (no half-written read)', async () => {
  if (!canSpawn) skip('child processes blocked in this sandbox: spawn EPERM')
  const s = scratch('xproc')
  writeDocs(s.docRoot)
  const [one, two] = await Promise.all([
    runWorker([s.cfg.packRoot, s.docRoot]),
    runWorker([s.cfg.packRoot, s.docRoot]),
  ])
  for (const worker of [one, two]) {
    assert.equal(worker.code, 0, 'worker must not throw: exit=' + worker.code + ' stdout=' + worker.out + ' stderr=' + worker.err)
    assert.ok(worker.parsed !== null && worker.parsed.ok === true, 'worker payload: ' + worker.out + ' / ' + worker.err)
    assert.equal(worker.parsed.docCount, 3)
    assert.equal(worker.parsed.stats.changed + worker.parsed.stats.failed, 0,
      'no worker may observe a half-built pack: ' + JSON.stringify(worker.parsed.stats))
    assert.ok(worker.parsed.stats.added === 3 || worker.parsed.stats.unchanged === 3,
      'each worker either built or observed the finished pack: ' + JSON.stringify(worker.parsed.stats))
  }
  assert.equal([one.parsed.stats.added, two.parsed.stats.added].filter((n) => n === 3).length, 1,
    'exactly one worker must have built the pack')
  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true, 'the final pack must be consistent')
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0, 'no lock may be left behind')
  const hit = runQuery(s.cfg.packRoot, '混凝土')
  assert.notEqual(hit.status, 'no_hits')
  assert.equal(hit.results[0].doc_id, 'a')
})

// ── 4. lock contention: foreign holder, timeout, stale preemption ───────────
await check('a foreign holder of the pack lock blocks ensureLibrary until released', async () => {
  const s = scratch('foreign')
  writeDocs(s.docRoot)
  const lockPath = lockPathForPack(s.cfg.packRoot)
  const foreign = await acquireLock(lockPath) // as another process would hold it
  const startedAt = Date.now()
  const pending = ensureLibrary(s.cfg)
  await new Promise((done) => setTimeout(done, 500))
  await foreign.release()
  const result = await pending
  const waited = Date.now() - startedAt
  assert.equal(result.docCount, 3, 'the waiter must finish the build once the lock frees up')
  assert.ok(waited >= 350, 'ensureLibrary must wait for the foreign lock, waited ' + waited + 'ms')
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0, 'both locks must be cleaned up')
})

await check('a held pack lock makes ensureLibrary fail with a clear LockTimeoutError', async () => {
  const s = scratch('timeout')
  writeDocs(s.docRoot)
  const lockPath = lockPathForPack(s.cfg.packRoot)
  const parentLock = parentLockPathForPack(s.cfg.packRoot)
  const held = await acquireLock(lockPath)
  const previous = process.env.DSH_KB_LOCK_TIMEOUT_MS
  process.env.DSH_KB_LOCK_TIMEOUT_MS = '800'
  try {
    await assert.rejects(() => ensureLibrary(s.cfg), (error) => {
      assert.equal(error.name, 'LockTimeoutError')
      assert.ok(error.message.includes(lockPath), 'must name the lock path: ' + error.message)
      assert.ok(error.message.includes('Another build is already running'), 'must explain the situation')
      assert.equal(error.holder.pid, process.pid)
      return true
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_KB_LOCK_TIMEOUT_MS
    else process.env.DSH_KB_LOCK_TIMEOUT_MS = previous
    await held.release()
  }
  assert.equal(existsSync(parentLock), false, 'a timed-out attempt must not leak the parent lock')
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
  const after = await ensureLibrary(s.cfg)
  assert.equal(after.docCount, 3, 'the pack must build normally once the lock is free')
})

await check('a stale pack lock is preempted instead of blocking forever', async () => {
  const s = scratch('stale')
  writeDocs(s.docRoot)
  mkdirSync(s.cfg.packRoot, { recursive: true })
  writeFileSync(join(s.cfg.packRoot, '.build.lock'), JSON.stringify({
    pid: 999999,
    createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    token: 'crashed-builder',
  }), 'utf8')
  const result = await ensureLibrary(s.cfg)
  assert.equal(result.docCount, 3, 'a stale lock must not block the build')
  assert.equal(result.stats.failed, 0)
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
})

await check('cross-process: a child process reports the lock timeout', async () => {
  if (!canSpawn) skip('child processes blocked in this sandbox: spawn EPERM')
  const s = scratch('busy')
  writeDocs(s.docRoot)
  await ensureLibrary(s.cfg)
  const lockPath = lockPathForPack(s.cfg.packRoot)
  const held = await acquireLock(lockPath)
  try {
    const worker = await runWorker([s.cfg.packRoot, s.docRoot], { DSH_KB_LOCK_TIMEOUT_MS: '1200' })
    assert.notEqual(worker.code, 0, 'must fail while the lock is held: ' + worker.out)
    assert.equal(worker.parsed.name, 'LockTimeoutError')
    assert.ok(worker.parsed.message.includes(lockPath), 'error must name the lock path: ' + worker.parsed.message)
  } finally {
    await held.release()
  }
  const again = await runWorker([s.cfg.packRoot, s.docRoot], { DSH_KB_LOCK_TIMEOUT_MS: '5000' })
  assert.equal(again.code, 0, 'a released lock must let the next build run: ' + again.out + again.err)
  assert.equal(again.parsed.ok, true)
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
})

await check('cross-process: a stale lock does not block a child process', async () => {
  if (!canSpawn) skip('child processes blocked in this sandbox: spawn EPERM')
  const s = scratch('stale-worker')
  writeDocs(s.docRoot)
  mkdirSync(s.cfg.packRoot, { recursive: true })
  writeFileSync(join(s.cfg.packRoot, '.build.lock'), JSON.stringify({
    pid: 999999,
    createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    token: 'crashed-builder',
  }), 'utf8')
  const worker = await runWorker([s.cfg.packRoot, s.docRoot])
  assert.equal(worker.code, 0, 'a stale lock must not block the build: ' + worker.out + worker.err)
  assert.equal(worker.parsed.ok, true)
  assert.equal(worker.parsed.docCount, 3)
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
})

// ── 5. self-healing ─────────────────────────────────────────────────────────
await check('corrupt kb.sqlite is detected and the pack is rebuilt from scratch', async () => {
  const s = scratch('heal-db')
  writeDocs(s.docRoot)
  assert.equal((await ensureLibrary(s.cfg)).docCount, 3)
  writeFileSync(join(s.cfg.packRoot, 'kb.sqlite'), 'this is not a sqlite database, just garbage bytes\n', 'utf8')

  const unhealthy = await checkPackHealth(s.cfg.packRoot)
  assert.equal(unhealthy.ok, false, 'a corrupt kb.sqlite must be detected')
  assert.ok(unhealthy.reason.includes('kb.sqlite'), 'reason must mention kb.sqlite: ' + unhealthy.reason)

  const healed = await ensureLibrary(s.cfg)
  assert.equal(healed.rebuilt, true)
  assert.equal(healed.docCount, 3)
  assert.deepEqual(healed.stats, { added: 3, changed: 0, unchanged: 0, removed: 0, failed: 0 })

  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true)
  const header = readFileSync(join(s.cfg.packRoot, 'kb.sqlite')).subarray(0, 16).toString('latin1')
  assert.ok(header.startsWith('SQLite format 3'), 'kb.sqlite must be a real database again, header=' + JSON.stringify(header))
  const hit = runQuery(s.cfg.packRoot, '混凝土')
  assert.notEqual(hit.status, 'no_hits')
  assert.equal(hit.results[0].doc_id, 'a')
  assert.equal(lockArtifacts(s.cfg.packRoot).length, 0)
})

await check('missing references/ is detected and the pack is rebuilt', async () => {
  const s = scratch('heal-refs')
  writeDocs(s.docRoot)
  await ensureLibrary(s.cfg)
  rmSync(join(s.cfg.packRoot, 'references'), { recursive: true, force: true })
  const unhealthy = await checkPackHealth(s.cfg.packRoot)
  assert.equal(unhealthy.ok, false)
  const healed = await ensureLibrary(s.cfg)
  assert.equal(healed.docCount, 3)
  assert.deepEqual(healed.stats, { added: 3, changed: 0, unchanged: 0, removed: 0, failed: 0 })
  assert.equal(existsSync(join(s.cfg.packRoot, 'references', 'a', 'doc.md')), true)
  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true)
})

await check('kb.sqlite vs manifest disagreement is detected and the pack is rebuilt', async () => {
  const s = scratch('heal-db-state')
  writeDocs(s.docRoot)
  await ensureLibrary(s.cfg)
  const db = new DatabaseSync(join(s.cfg.packRoot, 'kb.sqlite'))
  db.exec("DELETE FROM docs WHERE doc_id = 'b'")
  db.close()
  const unhealthy = await checkPackHealth(s.cfg.packRoot)
  assert.equal(unhealthy.ok, false, 'a missing docs row must be detected')
  const healed = await ensureLibrary(s.cfg)
  assert.equal(healed.docCount, 3)
  assert.deepEqual(healed.stats, { added: 3, changed: 0, unchanged: 0, removed: 0, failed: 0 })
  assert.deepEqual(manifestIds(s.cfg.packRoot), ['a', 'b', 'c'])
  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true)
})

await check('build_state vs manifest disagreement is detected and the pack is rebuilt', async () => {
  const s = scratch('heal-state')
  writeDocs(s.docRoot)
  await ensureLibrary(s.cfg)
  const statePath = join(s.cfg.packRoot, 'build_state.json')
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  delete state.documents['c']
  writeFileSync(statePath, JSON.stringify(state), 'utf8')
  const unhealthy = await checkPackHealth(s.cfg.packRoot)
  assert.equal(unhealthy.ok, false, 'an inconsistent build_state must be detected')
  const healed = await ensureLibrary(s.cfg)
  assert.equal(healed.docCount, 3)
  assert.deepEqual(healed.stats, { added: 3, changed: 0, unchanged: 0, removed: 0, failed: 0 })
  assert.equal((await checkPackHealth(s.cfg.packRoot)).ok, true)
})

// ── 6. narrow project scan (D:/AI/PKE acceptance) ───────────────────────────
await check('project library scans .trellis + docs + loose root *.md only', async () => {
  const projectRoot = 'D:/AI/PKE'
  if (!existsSync(projectRoot)) {
    console.log('      skip: ' + projectRoot + ' does not exist on this host')
    return
  }
  const project = defaultLibraries({ projectRoot, dshHome: join(root, 'dshhome') })[0]
  assert.deepEqual(project.roots, [
    resolve(join(projectRoot, '.trellis')),
    resolve(join(projectRoot, 'docs')),
  ], 'roots must be exactly .trellis + docs')
  assert.equal(project.roots.includes(resolve(projectRoot)), false, 'the project root itself must never be a scan root')
  for (const file of project.files) {
    assert.equal(dirname(file), resolve(projectRoot), 'files must be top-level documents only: ' + file)
    assert.equal(file.toLowerCase().endsWith('.md'), true)
  }

  const narrow = await scanDocuments(project)
  assert.ok(narrow.length > 0, 'the narrow scan must find the docs/ + .trellis documents')
  assert.ok(narrow.length < 100, 'the narrow scan must stay small, got ' + narrow.length)
  assert.equal(narrow.some((p) => p.includes('obsidian-backup')), false, 'obsidian-backup* dirs must be excluded')

  const whole = await scanDocuments({ id: 'project', roots: [projectRoot], files: [], packRoot: join(root, 'packs', 'whole-repo-probe') })
  assert.ok(whole.length > 500, 'the repository really has hundreds of md documents, got ' + whole.length)
  assert.ok(narrow.length * 10 < whole.length, 'narrow scan must be far smaller than the whole repo: ' + narrow.length + ' vs ' + whole.length)

  // Build with a temp pack root so the repository itself is never written to.
  const result = await ensureLibrary({ ...project, packRoot: join(root, 'packs', 'narrow-project') })
  assert.equal(result.docCount, narrow.length, 'docCount must equal the narrow scan')
  assert.ok(result.docCount < 100, 'docCount must be far below the whole-repo scan, got ' + result.docCount)
  assert.equal(result.stats.failed, 0)
  assert.equal(lockArtifacts(result.packRoot).length, 0)
  console.log('      narrow ' + narrow.length + ' docs vs whole repo ' + whole.length + ' md -> docCount=' + result.docCount)
})

await check('files: explicit single docs are unioned with roots and root-level only', async () => {
  const proj = join(root, 'proj-files')
  writeDoc(join(proj, 'README.md'), '# 项目说明\n\n根目录说明文件。\n')
  writeDoc(join(proj, 'notes.md'), '# 根目录笔记\n\n另一份根目录文件。\n')
  writeDoc(join(proj, '.hidden.md'), '# 隐藏\n\n不应被收录。\n')
  writeDoc(join(proj, 'sub', 'nested.md'), '# 子目录\n\n不应被收录。\n')
  writeDoc(join(proj, 'docs', 'd.md'), '# 文档\n\n正文。\n')
  writeDoc(join(proj, '.trellis', 't.md'), '# 约定\n\n正文。\n')
  const project = defaultLibraries({ projectRoot: proj, dshHome: join(root, 'dshhome') })[0]
  assert.deepEqual(project.files.map((f) => f.split(/[\\/]/).pop()).sort(), ['README.md', 'notes.md'])
  const inputs = await scanDocuments(project)
  assert.deepEqual(inputs.map((p) => p.split(/[\\/]/).pop()).sort(), ['README.md', 'd.md', 'notes.md', 't.md'])
  assert.equal(inputs.some((p) => p.includes('.hidden.md')), false)
  assert.equal(inputs.some((p) => p.includes('nested.md')), false)
})

// ── report ──────────────────────────────────────────────────────────────────
if (!KEEP_TMP) rmSync(root, { recursive: true, force: true })
console.log('')
console.log('passed: ' + passed + ', failed: ' + failures.length + ', skipped: ' + skipped)
if (failures.length > 0) {
  for (const failure of failures) console.log('  - ' + failure)
  process.exitCode = 1
}
