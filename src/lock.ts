/**
 * Cross-process build lock for a knowledge pack.
 *
 * Multiple sessions/processes may call ensureLibrary() on the same packRoot at
 * the same time, so a build must be serialized by a real OS-level, cross-process
 * lock — an in-process map would not stop a second process.
 *
 * The lock is an O_EXCL marker file (opened with the 'wx' flag, so creation is
 * atomic even on network filesystems) holding the owning pid, the acquisition
 * time and a random token:
 *
 *   { "pid": 12345, "createdAt": "2026-12-12T08:00:00.000Z", "token": "…" }
 *
 * - A lock older than staleMs (10 min by default) is considered abandoned and
 *   may be taken over, which also covers a crashed builder that never released.
 * - A fresh lock is waited for with exponential backoff (25 ms to 1 s) for up to
 *   timeoutMs (30 s by default); then a LockTimeoutError names the path, the
 *   holder and how to recover.
 * - release() only removes the file when its token is still ours, so a lock
 *   taken over by someone else is never deleted by the loser.
 *
 * Only node: builtins are used; no third-party dependencies.
 *
 * @module @dsh-external/dsh-kb-sieve/lock
 */

import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** Default age above which a held lock is treated as abandoned (crashed builder). */
export const DEFAULT_STALE_MS = 10 * 60 * 1000
/** Default longest time a caller waits for a fresh lock before failing. */
export const DEFAULT_TIMEOUT_MS = 30 * 1000
/** First backoff interval and its ceiling. */
export const DEFAULT_INITIAL_BACKOFF_MS = 25
export const DEFAULT_MAX_BACKOFF_MS = 1_000

/** Content of the lock marker file. */
export interface LockInfo {
  /** PID of the process that acquired the lock. */
  pid: number
  /** When it was acquired (ISO-8601 UTC). */
  createdAt: string
  /** Random token: a release only deletes a lock whose token is still ours. */
  token: string
}

/** Options for {@link acquireLock}; every timing value is overridable for tests. */
export interface LockOptions {
  /** Lock older than this is presumed abandoned and may be taken over. */
  staleMs?: number
  /** Max time to wait for a fresh lock before throwing LockTimeoutError. */
  timeoutMs?: number
  /** First retry interval (ms), doubled up to maxBackoffMs. */
  initialBackoffMs?: number
  /** Backoff ceiling (ms). */
  maxBackoffMs?: number
}

/** A held lock; always release() it, or the lock blocks others forever. */
export interface LockHandle {
  /** Absolute path of the marker file. */
  path: string
  /** The lock's own information. */
  info: LockInfo
  /** true once release() has been called. */
  released: boolean
  /** Unlink the marker file (only if we still own it). Idempotent. */
  release(): Promise<void>
}

/** Raised when no lock could be acquired within the wait budget. */
export class LockTimeoutError extends Error {
  readonly lockPath: string
  readonly waitedMs: number
  readonly holder: LockInfo | null

  constructor(lockPath: string, waitedMs: number, holder: LockInfo | null) {
    const who = holder === null
      ? 'the lock file is present but unreadable'
      : 'held by pid ' + String(holder.pid) + ' since ' + holder.createdAt
    super(
      'Another build is already running on ' + lockPath + ' (' + who + ').'
        + ' Waited ' + Math.round(waitedMs) + 'ms for it to finish. If that build is gone,'
        + ' delete ' + lockPath + ' (or wait until it is older than the stale timeout) and retry.',
    )
    this.name = 'LockTimeoutError'
    this.lockPath = lockPath
    this.waitedMs = waitedMs
    this.holder = holder
  }
}

function resolvedOptions(opts: LockOptions): {
  staleMs: number
  timeoutMs: number
  initialBackoffMs: number
  maxBackoffMs: number
} {
  return {
    staleMs: opts.staleMs ?? DEFAULT_STALE_MS,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    initialBackoffMs: Math.max(1, opts.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS),
    maxBackoffMs: Math.max(1, opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS),
  }
}

/** Read and parse a lock marker (null when absent or unparsable). */
export async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<LockInfo>
    if (typeof parsed.pid !== 'number' || typeof parsed.createdAt !== 'string' || typeof parsed.token !== 'string') {
      return null
    }
    return { pid: parsed.pid, createdAt: parsed.createdAt, token: parsed.token }
  } catch {
    return null
  }
}

/** Age of a lock marker in ms (null when it does not exist or is unparsable). */
export async function lockAgeMs(lockPath: string): Promise<number | null> {
  const info = await readLockInfo(lockPath)
  if (info !== null) {
    const created = Date.parse(info.createdAt)
    if (Number.isFinite(created)) return Date.now() - created
  }
  try {
    const s = await stat(lockPath)
    return Date.now() - s.mtimeMs
  } catch {
    return null
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Acquire the lock at lockPath, waiting (with exponential backoff) up to
 * timeoutMs. Returns a handle whose release() unlinks the file.
 *
 * An abandoned lock (age > staleMs) is deleted and immediately re-acquired, so a
 * crashed builder never blocks the pack forever. A lock whose file vanishes
 * between attempts is simply re-attempted.
 *
 * @throws LockTimeoutError when no fresh lock could be acquired in time.
 */
export async function acquireLock(lockPath: string, opts: LockOptions = {}): Promise<LockHandle> {
  const cfg = resolvedOptions(opts)
  await mkdir(dirname(lockPath), { recursive: true })
  const startedAt = Date.now()
  for (;;) {
    const info: LockInfo = {
      pid: process.pid,
      createdAt: new Date().toISOString(),
      token: randomBytes(8).toString('hex'),
    }
    // 'wx': create-only, fails with EEXIST when the file exists — atomic across processes.
    try {
      const file = await open(lockPath, 'wx')
      try {
        await file.writeFile(JSON.stringify(info, null, 2), 'utf8')
      } finally {
        await file.close()
      }
      const handle: LockHandle = {
        path: lockPath,
        info,
        released: false,
        release: async (): Promise<void> => {
          if (handle.released) return
          handle.released = true
          await releaseLock(lockPath, info)
        },
      }
      return handle
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // Held by someone else: take over only when it is stale.
      const age = await lockAgeMs(lockPath)
      if (age !== null && age > cfg.staleMs) {
        try {
          await unlink(lockPath)
        } catch {
          // someone else took over first — keep waiting for the winner
        }
        continue
      }
      const waited = Date.now() - startedAt
      if (waited >= cfg.timeoutMs) {
        throw new LockTimeoutError(lockPath, waited, await readLockInfo(lockPath))
      }
      // Exponential backoff plus a small jitter so waiting processes desync.
      const step = Math.floor(Math.log2(Math.max(1, waited / Math.max(1, cfg.initialBackoffMs))))
      const base = Math.min(cfg.maxBackoffMs, cfg.initialBackoffMs * 2 ** step)
      const delay = base + Math.random() * 50
      await sleep(Math.min(delay, Math.max(1, cfg.timeoutMs - waited)))
    }
  }
}

/** Release a lock owned by info; a no-op when it was taken over or never ours. */
export async function releaseLock(lockPath: string, info: LockInfo): Promise<void> {
  const current = await readLockInfo(lockPath)
  if (current === null || current.token !== info.token) return
  try {
    await unlink(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Acquire the lock, run run(), and release it — always. */
export async function withLock<T>(lockPath: string, opts: LockOptions, run: () => Promise<T>): Promise<T> {
  const handle = await acquireLock(lockPath, opts)
  try {
    return await run()
  } finally {
    await handle.release()
  }
}

/** Canonical lock file name inside a pack root. */
export const LOCK_FILENAME = '.build.lock'

/** Absolute lock path for a pack root (the visible status marker). */
export function lockPathForPack(packRoot: string): string {
  return join(packRoot, LOCK_FILENAME)
}

/**
 * Absolute path of a pack's durable mutex, kept in the pack's PARENT directory.
 *
 * buildSkill's full-rebuild path replaces the pack directory wholesale
 * (rm + rename), which would delete a lock stored inside the pack. The parent
 * directory is never removed by a build, so this marker is the lock that always
 * survives, while lockPathForPack() stays the visible per-pack status file.
 */
export function parentLockPathForPack(packRoot: string): string {
  return join(dirname(packRoot), '.' + basename(packRoot) + LOCK_FILENAME)
}
