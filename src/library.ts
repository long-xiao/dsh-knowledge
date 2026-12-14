/**
 * Library layer — binds a named knowledge library to its source roots and its
 * pack output, and keeps that pack in sync with those roots.
 *
 * A library is a LibraryConfig: which directories hold its documents (roots),
 * where the built pack lives (packRoot), and its id. The pack itself is owned
 * by build.ts: <packRoot>/kb.sqlite + references/ + manifest.json + SKILL.md +
 * build_state.json, and buildSkill writes target = join(outDir, skillName) —
 * hence outDir = dirname(packRoot) and skillName = basename(packRoot) below.
 *
 * Scanning rules (defensive: a library must never index a whole disk):
 *   - only .md / .txt files, each <= 2 MB, at most 5000 files per library;
 *   - skip node_modules, dist, build, obsidian-backup* and every dot-prefixed
 *     directory (.git, .dsh-verify, .pnpm-store, .obsidian-backup*); a
 *     dot-prefixed ROOT is still scanned (it is the caller's explicit choice);
 *   - symlinks are not followed (no cycles, no escaping a root);
 *   - a root that contains another root in the same config is scanned
 *     SHALLOWLY (its own files only);
 *   - loose root-level documents are passed explicitly as LibraryConfig.files
 *     (defaultLibraries does this for "<projectRoot>/*.md") instead of making
 *     the project root itself a scan root, which would index the whole repo.
 *
 * Concurrency & self-healing (see lock.ts): a build is serialized by a real
 * cross-process O_EXCL lock, and a pack whose kb.sqlite cannot be opened — or
 * whose build_state disagrees with the actual artifacts — is wiped and rebuilt
 * from scratch instead of being served broken.
 *
 * @module @dsh-external/dsh-kb-sieve/library
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { buildSkill } from './build.ts'
import { acquireLock, lockPathForPack, parentLockPathForPack, readLockInfo } from './lock.ts'
// Type-only: must stay a type import, or Node's type stripping turns it into a
// runtime named import that lock.ts does not export.
import type { LockOptions } from './lock.ts'

/** One knowledge library: where its sources are and where its pack lands. */
export interface LibraryConfig {
  /** 'project' | 'personal' | a custom id (also the pack's skill name). */
  id: string
  /** Absolute directories to scan for .md/.txt files. */
  roots: string[]
  /**
   * Optional explicit single files to index in addition to the roots' scan.
   * They are deliberate choices: they bypass the directory excludes and the
   * size cap, and are deduped against the scanned paths. Absent = roots only
   * (fully backward compatible).
   */
  files?: string[]
  /** Absolute pack output dir (contains references/ and kb.sqlite). */
  packRoot: string
}

/** Per-run build counters (mirror of build.ts's BuildResult.stats). */
export interface EnsureStats {
  added: number
  changed: number
  unchanged: number
  removed: number
  failed: number
}

/** Result of one {@link ensureLibrary} run. */
export interface EnsureResult {
  packRoot: string
  dbPath: string
  docCount: number
  /** true when the pack's content changed (added|changed|removed > 0). */
  rebuilt: boolean
  stats: EnsureStats
  ms: number
}

/** Verdict of the pack self-check performed before every build. */
export interface PackHealth {
  /** true when the pack is absent (nothing to heal) or consistent. */
  ok: boolean
  /** Reason the pack must be healed (null when ok). */
  reason: string | null
}

/** Files larger than this are skipped (a knowledge doc, not a data dump). */
const MAX_FILE_BYTES = 2 * 1024 * 1024
/** Hard cap on collected inputs across all roots of one library. */
const MAX_FILES = 5000
/** Recursion cap for a fully scanned root (container roots are shallow). */
const MAX_SCAN_DEPTH = 16
const DOC_EXTENSIONS = new Set(['.md', '.txt'])
/** Non-hidden junk dirs; dot-prefixed dirs are already covered by the dot rule
 * (.git, .dsh-verify, .pnpm-store, .obsidian-backup*). */
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'build'])
/** Obsidian vault backups ("obsidian-backup-20261207", ".obsidian-backup-*"):
 * whole-vault copies that must never be indexed, even inside docs/. */
const OBSIDIAN_BACKUP_RE = /^obsidian-backup/i
const DB_FILENAME = 'kb.sqlite'
const REFERENCES_DIRNAME = 'references'
const BUILD_STATE_FILENAME = 'build_state.json'
const MANIFEST_FILENAME = 'manifest.json'
/** Must match build.ts's SKILL_NAME_RE: buildSkill validates skillName. */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Case-insensitive dedupe key (Windows paths are case-insensitive). */
function pathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/** Cross-platform "is child strictly inside parent". */
function isInsideDir(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Directory entries that are never descended into. */
function isSkippedDirName(name: string): boolean {
  if (name.startsWith('.')) return true
  if (OBSIDIAN_BACKUP_RE.test(name)) return true
  return SKIP_DIR_NAMES.has(name)
}

interface ScanState {
  inputs: string[]
  seen: Set<string>
  truncated: boolean
  skippedLarge: number
}

/** Depth-first walk of one root. maxDepth = 0 reads the root's own files only
 * (used for a root that is merely a container of other roots). */
async function walkRoot(root: string, maxDepth: number, state: ScanState): Promise<void> {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (stack.length > 0 && !state.truncated) {
    const frame = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(frame.dir, { withFileTypes: true })
    } catch {
      continue // unreadable dir (permissions) — not fatal
    }
    // Deterministic order: identical trees always yield identical input order.
    entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
    for (const entry of entries) {
      if (state.truncated) break
      // Symlinks are skipped: they can loop or escape the root.
      if (entry.isSymbolicLink()) continue
      const abs = join(frame.dir, entry.name)
      if (entry.isDirectory()) {
        if (frame.depth >= maxDepth) continue
        if (isSkippedDirName(entry.name)) continue
        stack.push({ dir: abs, depth: frame.depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (!DOC_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      if (state.inputs.length >= MAX_FILES) {
        state.truncated = true
        break
      }
      let size = 0
      try {
        size = (await stat(abs)).size
      } catch {
        continue
      }
      if (size > MAX_FILE_BYTES) {
        state.skippedLarge += 1
        continue
      }
      const key = pathKey(abs)
      if (state.seen.has(key)) continue
      state.seen.add(key)
      state.inputs.push(abs)
    }
  }
}

/** Normalize + dedupe the configured roots (missing dirs are dropped). */
function normalizeRoots(roots: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of roots) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    const abs = resolve(raw)
    const key = pathKey(abs)
    if (seen.has(key)) continue
    seen.add(key)
    if (!existsSync(abs)) continue
    out.push(abs)
  }
  return out
}

/**
 * Collect every indexable document for a library: the roots' recursive scan
 * (with the excludes above) PLUS the explicit LibraryConfig.files (sorted,
 * deduped). Exported so callers/tests can preview what a library would index
 * without touching the pack.
 */
export async function scanDocuments(cfg: LibraryConfig): Promise<string[]> {
  const roots = normalizeRoots(cfg.roots ?? [])
  // A root that is an ancestor of another root is only a container for loose
  // files: scan its own files, never recurse (no whole-project crawl).
  const shallow = new Set<string>()
  for (const root of roots) {
    for (const other of roots) {
      if (other !== root && isInsideDir(other, root)) {
        shallow.add(pathKey(root))
        break
      }
    }
  }
  const state: ScanState = { inputs: [], seen: new Set<string>(), truncated: false, skippedLarge: 0 }
  for (const root of roots) {
    if (state.truncated) break
    const maxDepth = shallow.has(pathKey(root)) ? 0 : MAX_SCAN_DEPTH
    await walkRoot(root, maxDepth, state)
  }
  // Explicit single files (LibraryConfig.files). These are deliberate choices,
  // so they are not filtered by the directory excludes or the size cap, but
  // they still dedupe against everything the roots scan already found.
  for (const raw of cfg.files ?? []) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    if (state.inputs.length >= MAX_FILES) break
    const abs = resolve(raw)
    const key = pathKey(abs)
    if (state.seen.has(key)) continue
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(abs)
    } catch {
      continue // listed but gone/unreadable — ignore, like a missing root
    }
    if (!info.isFile()) continue
    state.seen.add(key)
    state.inputs.push(abs)
  }
  state.inputs.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
  return state.inputs
}

/** A pack counts as complete only when buildSkill can update it in place: the
 * DB, the references tree, and the build state it requires for force:false. */
function hasCompletePack(packRoot: string): boolean {
  return existsSync(join(packRoot, DB_FILENAME))
    && existsSync(join(packRoot, REFERENCES_DIRNAME))
    && existsSync(join(packRoot, BUILD_STATE_FILENAME))
}

/** docs[] length of an existing pack's manifest (0 when absent/unreadable). */
function manifestDocCount(packRoot: string): number {
  try {
    const data = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8')) as { docs?: unknown }
    return Array.isArray(data.docs) ? data.docs.length : 0
  } catch {
    return 0
  }
}

function emptyStats(): EnsureStats {
  return { added: 0, changed: 0, unchanged: 0, removed: 0, failed: 0 }
}

/** Display title for a pack (buildSkill stores it in manifest/SKILL.md). */
function libraryTitle(id: string): string {
  if (id === 'project') return '项目知识库'
  if (id === 'personal') return '个人知识库'
  return id
}

/** Lock timing overrides from the environment (tests / tight deployments). */
function lockOptionsFromEnv(): LockOptions {
  const opts: LockOptions = {}
  const timeout = Number(process.env.DSH_KB_LOCK_TIMEOUT_MS)
  if (Number.isFinite(timeout) && timeout > 0) opts.timeoutMs = timeout
  const stale = Number(process.env.DSH_KB_LOCK_STALE_MS)
  if (Number.isFinite(stale) && stale > 0) opts.staleMs = stale
  return opts
}

/** Collect the doc_ids / source paths a manifest declares (null if unusable). */
function readManifestIndex(packRoot: string): { ids: string[]; sources: string[] } | null {
  try {
    const data = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8')) as {
      docs?: Array<{ doc_id?: unknown; source_path?: unknown }>
    }
    if (!Array.isArray(data.docs)) return null
    const ids: string[] = []
    const sources: string[] = []
    for (const doc of data.docs) {
      const id = typeof doc.doc_id === 'string' ? doc.doc_id : ''
      if (!id) return null
      ids.push(id)
      const src = typeof doc.source_path === 'string' ? doc.source_path : ''
      if (src) sources.push(src)
    }
    return { ids, sources }
  } catch {
    return null
  }
}

/** Collect the source paths a build_state.json records (null if unusable). */
function readStateSources(packRoot: string): string[] | null {
  try {
    const data = JSON.parse(readFileSync(join(packRoot, BUILD_STATE_FILENAME), 'utf8')) as {
      documents?: Record<string, Record<string, { source_path?: unknown }>>
    }
    if (data.documents === null || typeof data.documents !== 'object') return null
    const sources: string[] = []
    for (const versions of Object.values(data.documents)) {
      if (versions === null || typeof versions !== 'object') return null
      for (const entry of Object.values(versions)) {
        const src = entry?.source_path
        if (typeof src === 'string' && src.length > 0) sources.push(src)
      }
    }
    return sources
  } catch {
    return null
  }
}

/**
 * Self-check a pack before building on it.
 *
 * kb.sqlite is opened read-only and its docs table is compared against the
 * manifest, the references tree and build_state.json; any mismatch means the
 * pack cannot be trusted incrementally and the caller heals it with a full
 * rebuild. An absent pack is not "unhealthy" — that is simply the first build.
 *
 * Only node: builtins are used; a read-only open never writes to the pack.
 */
export async function checkPackHealth(packRoot: string): Promise<PackHealth> {
  const dbPath = join(packRoot, DB_FILENAME)
  if (!existsSync(dbPath)) return { ok: true, reason: null }

  let conn: DatabaseSync
  try {
    conn = new DatabaseSync(dbPath, { readOnly: true })
    conn.exec('PRAGMA busy_timeout = 1000')
  } catch (error) {
    return { ok: false, reason: 'kb.sqlite unreadable: ' + (error as Error).message }
  }
  try {
    const manifest = readManifestIndex(packRoot)
    if (manifest === null) return { ok: false, reason: 'manifest.json is missing or malformed' }
    const refsRoot = join(packRoot, REFERENCES_DIRNAME)
    if (manifest.ids.length > 0 && !existsSync(refsRoot)) {
      return { ok: false, reason: 'references/ is missing while manifest.json lists documents' }
    }
    let refDirs: string[] = []
    try {
      refDirs = await readdir(refsRoot)
    } catch {
      refDirs = []
    }
    const refSet = new Set(refDirs)
    for (const id of manifest.ids) {
      if (!refSet.has(id)) return { ok: false, reason: 'references/' + id + '/ is missing from the pack' }
    }

    let dbIds: string[]
    try {
      const rows = conn.prepare('SELECT DISTINCT doc_id FROM docs').all() as Array<{ doc_id: string }>
      dbIds = rows.map((r) => r.doc_id)
    } catch (error) {
      return { ok: false, reason: 'kb.sqlite docs table unreadable: ' + (error as Error).message }
    }
    const dbSet = new Set(dbIds)
    const manifestIdSet = new Set(manifest.ids)
    for (const id of manifest.ids) {
      if (!dbSet.has(id)) return { ok: false, reason: 'kb.sqlite has no row for doc ' + id }
    }
    for (const id of dbIds) {
      if (!manifestIdSet.has(id)) return { ok: false, reason: 'kb.sqlite has doc ' + id + ' absent from manifest.json' }
    }

    const stateSources = readStateSources(packRoot)
    if (stateSources === null) {
      // An absent build_state is not corruption: buildSkill force-rebuilds it.
      if (existsSync(join(packRoot, BUILD_STATE_FILENAME))) {
        return { ok: false, reason: 'build_state.json is unreadable or malformed' }
      }
    } else if (stateSources.length > 0) {
      const manifestSources = new Set(manifest.sources)
      const stateSourceSet = new Set(stateSources)
      for (const src of manifest.sources) {
        if (!stateSourceSet.has(src)) return { ok: false, reason: 'build_state.json lacks ' + src }
      }
      for (const src of stateSources) {
        if (!manifestSources.has(src)) return { ok: false, reason: 'build_state.json is stale: ' + src }
      }
    }
    return { ok: true, reason: null }
  } finally {
    try {
      conn.close()
    } catch {
      // already closed — nothing to do
    }
  }
}

/** Delete a pack's contents so the next build produces it from scratch. */
async function healPack(packRoot: string): Promise<void> {
  await rm(packRoot, { recursive: true, force: true })
}

/**
 * Scan the library's roots and bring its pack up to date.
 *
 * The pack is built under a cross-process lock, so two sessions/processes
 * running ensureLibrary() on the same packRoot serialize instead of racing on
 * half-written artifacts; a caller that cannot get the lock within 30 s gets a
 * LockTimeoutError naming the holder.
 *
 * force is derived from the pack itself: a healthy, complete pack is updated
 * incrementally (buildSkill's add/change/remove/unchanged four-state pass);
 * a missing or inconsistent pack is rebuilt from scratch (force:true). If
 * kb.sqlite cannot be opened, or build_state disagrees with the manifest /
 * references, the pack is wiped and rebuilt from scratch before returning, so
 * no broken artifact survives the call.
 *
 * A library whose roots hold no documents is a valid no-op: buildSkill rejects
 * an empty input set, so nothing is built and the existing pack's doc count is
 * reported as-is (rebuilt:false, all counters zero).
 *
 * @throws when the pack layout is impossible (basename is not a skill name),
 * when the lock cannot be acquired in time (LockTimeoutError) or when
 * buildSkill fails (BuildError).
 */
export async function ensureLibrary(cfg: LibraryConfig, opts: { force?: boolean } = {}): Promise<EnsureResult> {
  const started = performance.now()
  const packRoot = resolve(cfg.packRoot)
  const skillName = basename(packRoot)
  const dbPath = join(packRoot, DB_FILENAME)
  if (!SKILL_NAME_RE.test(skillName)) {
    throw new Error(
      'Invalid packRoot "' + packRoot + '": its basename is the skill name and must match ' + SKILL_NAME_RE.source,
    )
  }

  const inputs = await scanDocuments(cfg)
  if (inputs.length === 0) {
    return {
      packRoot,
      dbPath,
      docCount: existsSync(join(packRoot, MANIFEST_FILENAME)) ? manifestDocCount(packRoot) : 0,
      rebuilt: false,
      stats: emptyStats(),
      ms: Math.max(0, performance.now() - started),
    }
  }

  const lockOpts = lockOptionsFromEnv()
  const parentLock = parentLockPathForPack(packRoot)
  const packLock = lockPathForPack(packRoot)

  // Parent-dir lock = the real mutex (survives buildSkill's full-rebuild rm);
  // <packRoot>/.build.lock = the visible "who is building" status marker.
  // The parent lock is the authority and is released on every exit path,
  // including a pack-lock timeout (otherwise a failed attempt would leave it).
  const parent = await acquireLock(parentLock, lockOpts)
  try {
    let pack = await acquireLock(packLock, lockOpts)
    try {
      const health = await checkPackHealth(packRoot)
      if (!health.ok && health.reason !== null) {
        await healPack(packRoot)
      }
      const complete = hasCompletePack(packRoot)
      const result = await buildSkill({
        skillName,
        title: libraryTitle(cfg.id),
        inputs,
        outDir: dirname(packRoot),
        force: opts.force === true || !complete,
      })

      const stats: EnsureStats = {
        added: result.stats.added,
        changed: result.stats.changed,
        unchanged: result.stats.unchanged,
        removed: result.stats.removed,
        failed: result.stats.failed,
      }

      // buildSkill's full-rebuild path replaces the pack directory wholesale, so
      // the pack-level marker file may be gone: re-create it on the fresh pack so
      // the lock keeps reporting this builder until the very end of the call.
      const current = await readLockInfo(packLock)
      if (current === null || current.token !== pack.info.token) {
        await pack.release().catch(() => {})
        pack = await acquireLock(packLock, lockOpts)
      }

      return {
        packRoot,
        dbPath,
        docCount: result.docCount,
        rebuilt: stats.added > 0 || stats.changed > 0 || stats.removed > 0,
        stats,
        ms: Math.max(0, performance.now() - started),
      }
    } finally {
      await pack.release().catch(() => {})
    }
  } finally {
    await parent.release().catch(() => {})
  }
}

/** Resolve the DSH home dir: opts.dshHome > DSH_HOME env > ~/.dsh. */
function resolveDshHome(opts: { projectRoot?: string; dshHome?: string }): string {
  if (opts.dshHome !== undefined && opts.dshHome.length > 0) return resolve(opts.dshHome)
  const env = process.env.DSH_HOME
  if (env !== undefined && env.trim().length > 0) return resolve(env)
  return resolve(join(homedir(), '.dsh'))
}

function addExistingDir(target: string[], dir: string): void {
  if (existsSync(dir)) target.push(resolve(dir))
}

/**
 * .md files sitting DIRECTLY in the project root — no recursion, no hidden
 * files, no subdirectories. They are contributed through LibraryConfig.files
 * instead of making the project root a scan root, so a project library never
 * crawls the whole repository (backups, build output, thousands of docs).
 */
function collectLooseRootDocuments(dir: string): string[] {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith('.')) continue
    if (extname(entry.name).toLowerCase() !== '.md') continue
    out.push(resolve(join(dir, entry.name)))
  }
  out.sort()
  return out
}

/**
 * The built-in libraries.
 *
 * project:  roots = <projectRoot>/.trellis + <projectRoot>/docs (existing only);
 *           files = the *.md files sitting directly in <projectRoot> (no
 *           recursion, no hidden files). The project root is deliberately NOT
 *           a scan root: that would crawl the whole repository.
 *           Pack: <projectRoot>/.dsh-kb/project
 * personal: roots = <dshHome>/memory/memories + <dshHome>/trellis/memory
 *           (existing only); no explicit files.
 *           Pack: <dshHome>/trellis/packs/personal
 */
export function defaultLibraries(opts: { projectRoot?: string; dshHome?: string } = {}): LibraryConfig[] {
  const projectRoot = resolve(opts.projectRoot ?? process.cwd())
  const dshHome = resolveDshHome(opts)

  const projectRoots: string[] = []
  addExistingDir(projectRoots, join(projectRoot, '.trellis'))
  addExistingDir(projectRoots, join(projectRoot, 'docs'))
  const projectFiles = collectLooseRootDocuments(projectRoot)

  const personalRoots: string[] = []
  addExistingDir(personalRoots, join(dshHome, 'memory', 'memories'))
  addExistingDir(personalRoots, join(dshHome, 'trellis', 'memory'))

  return [
    { id: 'project', roots: projectRoots, files: projectFiles, packRoot: join(projectRoot, '.dsh-kb', 'project') },
    { id: 'personal', roots: personalRoots, packRoot: join(dshHome, 'trellis', 'packs', 'personal') },
  ]
}

/**
 * Look up a library config by id.
 *
 * Built-in ids win. Any other id is treated as a custom library: its pack
 * follows the personal-library convention (<dshHome>/trellis/packs/<id>) and
 * its roots stay empty — the caller fills them in, since no convention can
 * guess where a custom library's documents live.
 *
 * @throws for an id that is neither built-in nor a valid skill name.
 */
export function resolveLibrary(id: string, opts: { projectRoot?: string; dshHome?: string } = {}): LibraryConfig {
  const libraries = defaultLibraries(opts)
  const found = libraries.find((lib) => lib.id === id)
  if (found) return found
  if (!SKILL_NAME_RE.test(id)) {
    throw new Error(
      'Unknown library "' + id + '": expected ' + libraries.map((lib) => lib.id).join(' / ')
        + ' or a custom id matching ' + SKILL_NAME_RE.source,
    )
  }
  return { id, roots: [], packRoot: join(resolveDshHome(opts), 'trellis', 'packs', id) }
}
