#!/usr/bin/env node
/**
 * migrate.mjs — 把散落的 Markdown 归入 .trellis/notes。
 *
 * 行为约定（与 task-7 一致）：
 *   1. 默认「只打印将要做什么」（dry-run），不会改动磁盘。
 *   2. 传 --apply 才真正执行；执行前先把将要移动的所有文件备份到
 *      .trellis/backup-<时间戳>/（保留原始相对路径，并写 MANIFEST.json）。
 *   3. 绝不移动 .trellis 内已有的文件（整棵 .trellis 目录都在扫描时被跳过）。
 *   4. 只处理 .md；跳过 node_modules / dist / build / 所有点开头目录 / 符号链接。
 *
 * 用法：
 *   node scripts/migrate.mjs                  # dry-run（默认）：只打印计划
 *   node scripts/migrate.mjs --apply          # 备份后真正移动
 *   node scripts/migrate.mjs --root <dir>     # 指定项目根（默认当前目录）
 *   node scripts/migrate.mjs --skip foo.md     # 额外跳过某个文件名（可重复）
 *   node scripts/migrate.mjs --all            # 关闭默认文件名跳过（README 等也会迁）
 *   node scripts/migrate.mjs --help
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

// 默认跳过的、属于工程脚手架而非知识内容的 Markdown（可用 --all 关闭）。
const DEFAULT_SKIP_NAMES = new Set([
  'readme.md', 'changelog.md', 'changes.md', 'contributing.md',
  'security.md', 'code_of_conduct.md', 'agents.md', 'claude.md',
])
// 永不进入的目录（点开头目录另行统一跳过）。
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'build', '.git'])
const DEFAULT_SKIP_DIRS = new Set(['node_modules', 'dist', 'build'])

function usage() {
  console.log('migrate.mjs — 把散落的 Markdown 归入 .trellis/notes（默认 dry-run）')
  console.log('')
  console.log('  node scripts/migrate.mjs                  # 只打印计划（默认）')
  console.log('  node scripts/migrate.mjs --apply          # 备份到 .trellis/backup-<时间戳>/ 后移动')
  console.log('  --root <dir>    指定项目根（默认当前工作目录）')
  console.log('  --skip <name>   额外跳过某文件名（可重复，如 --skip index.md）')
  console.log('  --all           关闭默认文件名跳过（README.md 等也纳入）')
  console.log('  --dry-run       显式 dry-run（默认即此模式）')
  console.log('  --help, -h      显示本帮助')
}

function parseArgs(argv) {
  const opts = { apply: false, root: process.cwd(), all: false, skip: [], help: false }
  const args = argv.slice(2)
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--apply' || arg === '--execute' || arg === '--no-dry-run' || arg === '-a') {
      opts.apply = true
    } else if (arg === '--dry-run' || arg === '-n') {
      opts.apply = false
    } else if (arg === '--all') {
      opts.all = true
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--root') {
      const value = args[i + 1]
      if (value === undefined) throw new Error('--root 需要一个目录参数')
      opts.root = value
      i += 1
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length)
    } else if (arg === '--skip') {
      const value = args[i + 1]
      if (value === undefined) throw new Error('--skip 需要一个文件名参数')
      opts.skip.push(value)
      i += 1
    } else if (arg.startsWith('--skip=')) {
      opts.skip.push(arg.slice('--skip='.length))
    } else {
      throw new Error('未知参数：' + arg)
    }
  }
  return opts
}

function timestamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate())
    + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
}

async function pathExists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function isDirectory(p) {
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

/** 递归收集 root 下所有待迁移的 .md（跳过 .trellis 整棵树）。 */
async function collectMarkdown(root, trellisDir, skipNames) {
  const found = []
  async function walk(dir) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (abs === trellisDir) continue
        if (entry.name.startsWith('.')) continue
        if (DEFAULT_SKIP_DIRS.has(entry.name.toLowerCase())) continue
        await walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (path.extname(entry.name).toLowerCase() !== '.md') continue
      if (skipNames.has(entry.name.toLowerCase())) continue
      found.push(abs)
    }
  }
  await walk(root)
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return found
}

/** 已在 .trellis/notes 里的文件名（小写），用于避免覆盖。 */
async function existingNoteNames(notesDir) {
  const names = new Set()
  try {
    const entries = await fs.readdir(notesDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile()) names.add(entry.name.toLowerCase())
    }
  } catch {
    // notes 目录还不存在——正常
  }
  return names
}

/** 生成不冲突的目标文件名（平铺；冲突追加 -1/-2…）。 */
function uniqueNoteName(basename, used) {
  let candidate = basename
  let n = 1
  while (used.has(candidate.toLowerCase())) {
    const ext = path.extname(basename)
    const stem = basename.slice(0, basename.length - ext.length)
    candidate = stem + '-' + n + ext
    n += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/** 读取文件开头，粗略判断是否有 frontmatter（仅用于提示，不阻断迁移）。 */
async function hasFrontmatter(abs) {
  try {
    const fh = await fs.open(abs, 'r')
    try {
      const buffer = Buffer.alloc(4)
      await fh.read(buffer, 0, 4, 0)
      return buffer.toString('utf8').replace(/^\uFEFF/, '').startsWith('---')
    } finally {
      await fh.close()
    }
  } catch {
    return false
  }
}

async function buildPlan(root, opts) {
  const trellisDir = path.join(root, '.trellis')
  const notesDir = path.join(trellisDir, 'notes')
  const skipNames = new Set(opts.all ? [] : DEFAULT_SKIP_NAMES)
  for (const extra of opts.skip) skipNames.add(path.basename(extra).toLowerCase())

  const files = await collectMarkdown(root, trellisDir, skipNames)
  const used = await existingNoteNames(notesDir)
  const plan = []
  let noFrontmatter = 0
  for (const abs of files) {
    const rel = path.relative(root, abs)
    const name = uniqueNoteName(path.basename(abs), used)
    const target = path.join(notesDir, name)
    if (!(await hasFrontmatter(abs))) noFrontmatter += 1
    plan.push({ source: abs, rel, target, targetRel: path.join('.trellis', 'notes', name) })
  }
  return { notesDir, plan, noFrontmatter }
}

/** 备份所有将要移动的文件到 .trellis/backup-<时间戳>/（保留原始相对路径）。 */
async function writeBackup(root, plan, stamp) {
  let backupDir = path.join(root, '.trellis', 'backup-' + stamp)
  let n = 1
  while (await pathExists(backupDir)) {
    backupDir = path.join(root, '.trellis', 'backup-' + stamp + '-' + n)
    n += 1
  }
  await fs.mkdir(backupDir, { recursive: true })
  const moves = []
  for (const item of plan) {
    const dest = path.join(backupDir, item.rel)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.copyFile(item.source, dest)
    moves.push({ from: item.rel, to: path.relative(root, item.target) })
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    root,
    movedCount: plan.length,
    moves,
  }
  await fs.writeFile(path.join(backupDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return backupDir
}

async function moveFile(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true })
  try {
    await fs.rename(source, target)
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await fs.copyFile(source, target)
      await fs.unlink(source)
    } else {
      throw error
    }
  }
}

function printPlan(root, plan) {
  for (const item of plan) {
    console.log('  ' + item.rel + '  ->  ' + item.targetRel)
  }
  console.log('')
  console.log('[dry-run] ' + plan.length + ' 个文件将归入 ' + path.join('.trellis', 'notes') + '（未改动磁盘）')
  console.log('默认 dry-run。确认无误后加 --apply 执行（会先备份到 .trellis/backup-<时间戳>/）。')
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv)
  } catch (error) {
    console.error(String(error && error.message ? error.message : error))
    usage()
    return 2
  }
  if (opts.help) {
    usage()
    return 0
  }
  const root = path.resolve(opts.root)
  if (!(await isDirectory(root))) {
    console.error('项目根不是目录：' + root)
    return 2
  }

  const { plan, noFrontmatter } = await buildPlan(root, opts)
  if (plan.length === 0) {
    console.log('没有需要迁移的散落 Markdown（.trellis 之外没有找到可迁移的 .md）。')
    if (noFrontmatter > 0) console.log('（' + noFrontmatter + ' 个文件缺少 frontmatter，见 docs/CONVENTIONS.md）')
    return 0
  }

  if (!opts.apply) {
    printPlan(root, plan)
    if (noFrontmatter > 0) {
      console.log('注意：其中 ' + noFrontmatter + ' 个文件缺少 frontmatter，迁移后建议按 docs/CONVENTIONS.md 补齐必填字段。')
    }
    return 0
  }

  const stamp = timestamp()
  const backupDir = await writeBackup(root, plan, stamp)
  console.log('已备份到 ' + path.relative(root, backupDir) + '（' + plan.length + ' 个文件）')
  let moved = 0
  for (const item of plan) {
    await moveFile(item.source, item.target)
    moved += 1
    console.log('  moved ' + item.rel + ' -> ' + item.targetRel)
  }
  console.log('完成：移动 ' + moved + ' 个文件到 .trellis/notes。')
  console.log('备份：' + path.relative(root, backupDir) + '（含 MANIFEST.json，可据此回滚）')
  if (noFrontmatter > 0) console.log('注意：' + noFrontmatter + ' 个文件缺少 frontmatter，请按 docs/CONVENTIONS.md 补齐。')
  return 0
}

main()
  .then((code) => { process.exitCode = code })
  .catch((error) => {
    console.error('迁移失败：' + (error && error.stack ? error.stack : error))
    process.exitCode = 1
  })
