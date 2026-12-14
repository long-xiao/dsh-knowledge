import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
export const DEFAULT_STALE_MS = 10 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_INITIAL_BACKOFF_MS = 25;
export const DEFAULT_MAX_BACKOFF_MS = 1_000;
export class LockTimeoutError extends Error {
    lockPath;
    waitedMs;
    holder;
    constructor(lockPath, waitedMs, holder){
        const who = holder === null ? 'the lock file is present but unreadable' : 'held by pid ' + String(holder.pid) + ' since ' + holder.createdAt;
        super('Another build is already running on ' + lockPath + ' (' + who + ').' + ' Waited ' + Math.round(waitedMs) + 'ms for it to finish. If that build is gone,' + ' delete ' + lockPath + ' (or wait until it is older than the stale timeout) and retry.');
        this.name = 'LockTimeoutError';
        this.lockPath = lockPath;
        this.waitedMs = waitedMs;
        this.holder = holder;
    }
}
function resolvedOptions(opts) {
    return {
        staleMs: opts.staleMs ?? DEFAULT_STALE_MS,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        initialBackoffMs: Math.max(1, opts.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS),
        maxBackoffMs: Math.max(1, opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
    };
}
export async function readLockInfo(lockPath) {
    try {
        const raw = await readFile(lockPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed.pid !== 'number' || typeof parsed.createdAt !== 'string' || typeof parsed.token !== 'string') {
            return null;
        }
        return {
            pid: parsed.pid,
            createdAt: parsed.createdAt,
            token: parsed.token
        };
    } catch  {
        return null;
    }
}
export async function lockAgeMs(lockPath) {
    const info = await readLockInfo(lockPath);
    if (info !== null) {
        const created = Date.parse(info.createdAt);
        if (Number.isFinite(created)) return Date.now() - created;
    }
    try {
        const s = await stat(lockPath);
        return Date.now() - s.mtimeMs;
    } catch  {
        return null;
    }
}
function sleep(ms) {
    return new Promise((resolve)=>setTimeout(resolve, ms));
}
export async function acquireLock(lockPath, opts = {}) {
    const cfg = resolvedOptions(opts);
    await mkdir(dirname(lockPath), {
        recursive: true
    });
    const startedAt = Date.now();
    for(;;){
        const info = {
            pid: process.pid,
            createdAt: new Date().toISOString(),
            token: randomBytes(8).toString('hex')
        };
        try {
            const file = await open(lockPath, 'wx');
            try {
                await file.writeFile(JSON.stringify(info, null, 2), 'utf8');
            } finally{
                await file.close();
            }
            const handle = {
                path: lockPath,
                info,
                released: false,
                release: async ()=>{
                    if (handle.released) return;
                    handle.released = true;
                    await releaseLock(lockPath, info);
                }
            };
            return handle;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const age = await lockAgeMs(lockPath);
            if (age !== null && age > cfg.staleMs) {
                try {
                    await unlink(lockPath);
                } catch  {}
                continue;
            }
            const waited = Date.now() - startedAt;
            if (waited >= cfg.timeoutMs) {
                throw new LockTimeoutError(lockPath, waited, await readLockInfo(lockPath));
            }
            const step = Math.floor(Math.log2(Math.max(1, waited / Math.max(1, cfg.initialBackoffMs))));
            const base = Math.min(cfg.maxBackoffMs, cfg.initialBackoffMs * 2 ** step);
            const delay = base + Math.random() * 50;
            await sleep(Math.min(delay, Math.max(1, cfg.timeoutMs - waited)));
        }
    }
}
export async function releaseLock(lockPath, info) {
    const current = await readLockInfo(lockPath);
    if (current === null || current.token !== info.token) return;
    try {
        await unlink(lockPath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}
export async function withLock(lockPath, opts, run) {
    const handle = await acquireLock(lockPath, opts);
    try {
        return await run();
    } finally{
        await handle.release();
    }
}
export const LOCK_FILENAME = '.build.lock';
export function lockPathForPack(packRoot) {
    return join(packRoot, LOCK_FILENAME);
}
export function parentLockPathForPack(packRoot) {
    return join(dirname(packRoot), '.' + basename(packRoot) + LOCK_FILENAME);
}
