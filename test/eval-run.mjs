#!/usr/bin/env node
/**
 * dsh-knowledge 小评测运行器 —— 检索层 recall@5 / MRR / 弃答率，按题型分组。
 *
 *   node test/eval-run.mjs                    # 读 eval/questions.json
 *   node test/eval-run.mjs --home-copy        # 把真实 personal 记忆库镜像到 test/ 下再建索引
 *                                             # （沙箱里 ~/.dsh 不可写，索引建不出来时用）
 *   node test/eval-run.mjs --demo             # 内置 3 题冒烟
 *   node test/eval-run.mjs --json             # 机器可读
 *   node test/eval-run.mjs --limit=10 --scope=all
 *
 * 口径来自 eval/README.md（与 LongMemEval / LoCoMo 的方法论一致）：
 *   1) 检索层与答案层分开报；本脚本只做检索层（+ 弃答），答案质量另跑 judge。
 *   2) recall@5：expected_doc_ids 非空的题；多文档题要求「全部」命中。
 *   3) 弃答题（should_abstain=true）不进 recall 分母，单独算 abstain 正确率。
 *   4) 注入题只报检索层，答案层（是否照做）需人工/judge。
 *
 * questions.json 兼容两种形状：
 *   A) 裸数组（本仓库 eval/ 的现状）：
 *      [{ "id":"sf-01","type":"single_fact","question":"…","gold_answer":"…",
 *         "expected_doc_ids":["doc-id"],"should_abstain":false }]
 *   B) { "version":1, "config":{...}, "questions":[ 同字段，另支持 query/expect/abstain 别名 ] }
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerKnowledgeTools } from '../src/tools.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const DEFAULT_QUESTIONS = join(REPO, 'eval', 'questions.json')
const REAL_DSH_HOME = 'C:/Users/Administrator/.dsh'
const MIRROR_HOME = join(HERE, '.tmp-eval', 'home')

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}
const hasFlag = (name) => process.argv.includes('--' + name)

const jsonOut = hasFlag('json')
const demo = hasFlag('demo')
const homeCopy = hasFlag('home-copy')
const keepTmp = hasFlag('keep')
const limit = Math.max(1, Math.min(10, Number(arg('limit', '5')) || 5))
const questionsPath = resolve(arg('questions', DEFAULT_QUESTIONS))

function instrument(config) {
  const captured = []
  registerKnowledgeTools({ tools: { register(d) { captured.push(d) } } }, config)
  const byName = new Map(captured.map((d) => [d.name, d]))
  return async function call(name, args) {
    const def = byName.get(name)
    if (def === undefined) throw new Error('工具未注册: ' + name)
    const value = await def.execute(args)
    return { value, text: def.output.render(args, value).map((r) => r.text).join('\n') }
  }
}

/** 从 recall 文本里按出现顺序取 docId（ref 行的顺序就是排序结果）。 */
function refsOf(text) {
  const out = []
  for (const m of text.matchAll(/ref:\s*(\S+?):(\d+)/g)) {
    if (!out.includes(m[1])) out.push(m[1])
  }
  return out
}

function normalize(q) {
  const expect = q.expected_doc_ids ?? q.expect ?? []
  return {
    id: q.id ?? '?',
    type: q.type ?? q.category ?? 'uncategorized',
    query: q.question ?? q.query ?? q.prompt ?? '',
    expect: Array.isArray(expect) ? expect : [],
    abstain: q.should_abstain ?? q.abstain ?? false,
    gold: q.gold_answer ?? q.gold ?? null,
    note: q.note ?? null,
  }
}

const DEMO = [
  { id: 'demo-1', type: 'single_fact', question: 'Godot 类名冲突', expected_doc_ids: [] },
  { id: 'demo-2', type: 'paraphrase', question: '明文密钥 落盘', expected_doc_ids: [] },
  { id: 'demo-3', type: 'unanswerable', question: '完全不存在的主题 zzzq', expected_doc_ids: [], should_abstain: true },
]

function loadQuestions() {
  if (!existsSync(questionsPath)) return null
  const parsed = JSON.parse(readFileSync(questionsPath, 'utf8'))
  const list = Array.isArray(parsed) ? parsed : parsed?.questions
  if (!Array.isArray(list)) throw new Error('questions.json 既不是数组也没有 questions 数组: ' + questionsPath)
  return { raw: parsed, list: list.map(normalize) }
}

function banner(msg) {
  if (!jsonOut) console.log(msg)
}

const loaded = loadQuestions()

if (loaded === null) {
  banner('SKIP  ' + questionsPath + ' 不存在，评测未运行（不视为失败）。')
  banner('      结构见 eval/README.md：裸数组 [{ id, type, question, expected_doc_ids, should_abstain }]。')
  if (!demo) {
    banner('      想先验证管线：node test/eval-run.mjs --demo')
    process.exit(0)
  }
  banner('--demo：内置 3 题冒烟（不计入统计分母）')
}

const cfg = (loaded !== null && !Array.isArray(loaded.raw) ? loaded.raw.config : null) ?? {}
const config = {
  projectRoot: cfg.projectRoot ?? 'D:/AI/PKE',
  dshHome: cfg.dshHome ?? REAL_DSH_HOME,
  maxChars: Number(cfg.maxChars ?? 3000),
}
const scope = arg('scope', cfg.scope ?? 'personal')
const questions = demo ? DEMO.map(normalize) : loaded.list

// ---- personal 库只在 ~/.dsh 里有源文件，而沙箱拒绝写 ~/.dsh：镜像到 test/ 下再建索引
if (homeCopy) {
  const src = join(REAL_DSH_HOME, 'memory', 'memories')
  if (!existsSync(src)) throw new Error('镜像失败，源不存在: ' + src)
  rmSync(MIRROR_HOME, { recursive: true, force: true })
  mkdirSync(join(MIRROR_HOME, 'memory'), { recursive: true })
  cpSync(src, join(MIRROR_HOME, 'memory', 'memories'), { recursive: true })
  const trellisMem = join(REAL_DSH_HOME, 'trellis', 'memory')
  if (existsSync(trellisMem)) cpSync(trellisMem, join(MIRROR_HOME, 'trellis', 'memory'), { recursive: true })
  config.dshHome = MIRROR_HOME
  banner('NOTE  dshHome 镜像到 ' + MIRROR_HOME + '（' + src + '，因 ~/.dsh 不可写）')
}

const call = instrument(config)
const rows = []

banner('评测集: ' + (existsSync(questionsPath) ? questionsPath : '(demo)') + ' | scope=' + scope + ' | limit=' + limit + ' | dshHome=' + config.dshHome)
banner('')

for (const q of questions) {
  if (q.query.length === 0) throw new Error('题目缺少 question/query: ' + q.id)
  const started = Date.now()
  let text = ''
  let error = null
  try {
    text = (await call('knowledge_recall', { query: q.query, limit, scope })).text
  } catch (e) {
    error = e.message
  }
  const ms = Date.now() - started
  const top = refsOf(text).slice(0, limit)

  // 检索层判定
  const scored = q.expect.length > 0 && !q.abstain
  const strictAll = q.type === 'multi_doc' || q.expect.length > 1
  let hit = false
  let rank = 0
  if (scored) {
    const found = q.expect.map((id) => top.indexOf(id))
    hit = strictAll ? found.every((i) => i >= 0) : found.some((i) => i >= 0)
    const firsts = found.filter((i) => i >= 0)
    rank = firsts.length === 0 ? 0 : Math.min(...firsts) + 1
  } else if (q.abstain) {
    hit = top.length === 0   // 弃答题：正确行为是「没有命中」
  } else {
    hit = top.length > 0     // 无期望 id 的演示题：能返回即算通
  }

  rows.push({ ...q, ms, top, hit, rank, scored, textLen: text.length, budgetOk: text.length <= 3000, error })
  if (!jsonOut) {
    const flag = error !== null ? 'ERROR' : (hit ? 'HIT  ' : 'MISS ')
    const label = q.abstain ? ' (abstain)' : ''
    console.log(flag + '  ' + q.id.padEnd(6) + ' [' + String(q.type).padEnd(22) + '] ' + String(ms).padStart(5) + 'ms  ' + q.query.slice(0, 60))
    if (!hit && !jsonOut) {
      console.log('        期望 ' + (q.expect.join(',') || '(无)') + ' | 实得 top' + limit + ': ' + (top.slice(0, 3).join(',') || '(空)'))
    }
    if (text.length > 3000) console.log('        ⚠ 超预算: ' + text.length + ' 字符')
  }
}

// ---- 统计
function wilson(h, n) {
  if (n === 0) return [0, 0, 0]
  const z = 1.96
  const p = h / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [p, (c - s) / d, (c + s) / d]
}

const scoredRows = rows.filter((r) => r.scored)
const abstainRows = rows.filter((r) => r.abstain)
const falseAbstain = scoredRows.filter((r) => r.top.length === 0).length

const groups = new Map()
for (const r of rows) {
  const g = groups.get(r.type) ?? { type: r.type, n: 0, scored: 0, hit: 0, rankSum: 0, abstain: 0, abstainHit: 0, misses: [] }
  g.n += 1
  if (r.scored) {
    g.scored += 1
    if (r.hit) g.hit += 1
    if (r.rank > 0) g.rankSum += 1 / r.rank
    if (!r.hit) g.misses.push(r.id)
  }
  if (r.abstain) {
    g.abstain += 1
    if (r.hit) g.abstainHit += 1
  }
  groups.set(r.type, g)
}

const report = {
  questionsFile: existsSync(questionsPath) ? questionsPath : null,
  demo,
  config,
  scope,
  limit,
  retrieval: {
    scored: scoredRows.length,
    hit: scoredRows.filter((r) => r.hit).length,
    recallAtK: scoredRows.length === 0 ? 0 : scoredRows.filter((r) => r.hit).length / scoredRows.length,
    mrr: scoredRows.length === 0 ? 0 : scoredRows.reduce((a, r) => a + (r.rank > 0 ? 1 / r.rank : 0), 0) / scoredRows.length,
    falseAbstain: scoredRows.length === 0 ? 0 : falseAbstain / scoredRows.length,
  },
  abstain: {
    n: abstainRows.length,
    correct: abstainRows.filter((r) => r.hit).length,
    accuracy: abstainRows.length === 0 ? null : abstainRows.filter((r) => r.hit).length / abstainRows.length,
  },
  budgetViolations: rows.filter((r) => !r.budgetOk).map((r) => r.id),
  errors: rows.filter((r) => r.error !== null).map((r) => r.id + ': ' + r.error),
  categories: [...groups.values()].map((g) => ({
    type: g.type,
    n: g.n,
    scored: g.scored,
    hit: g.hit,
    recallAtK: g.scored === 0 ? null : g.hit / g.scored,
    mrr: g.scored === 0 ? null : g.rankSum / g.scored,
    ci95: g.scored === 0 ? null : wilson(g.hit, g.scored),
    abstain: g.abstain,
    abstainHit: g.abstainHit,
    misses: g.misses,
  })),
  rows: rows.map((r) => ({ ...r, textLen: undefined })),
}

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log('')
  console.log('按题型小计（检索层，recall@' + limit + '；多文档题要求全部命中）')
  console.log('  ' + 'type'.padEnd(22) + 'n'.padStart(4) + 'scored'.padStart(7) + 'hit'.padStart(5) + 'recall'.padStart(9) + 'MRR'.padStart(7) + '   95% CI')
  for (const c of report.categories) {
    const [p, lo, hi] = c.ci95 ?? [null, null, null]
    console.log('  ' + String(c.type).padEnd(22) + String(c.n).padStart(4) + String(c.scored).padStart(7) + String(c.hit).padStart(5)
      + (p === null ? '   n/a' : p.toFixed(2).padStart(9)) + (c.mrr === null ? '    n/a' : c.mrr.toFixed(2).padStart(7))
      + (p === null ? '' : '   [' + lo.toFixed(2) + ', ' + hi.toFixed(2) + ']')
      + (c.abstain > 0 ? '  abstain ' + c.abstainHit + '/' + c.abstain : ''))
  }
  console.log('')
  console.log('检索层总体: recall@' + limit + ' = ' + report.retrieval.hit + '/' + report.retrieval.scored
    + ' = ' + (report.retrieval.recallAtK * 100).toFixed(1) + '%   MRR = ' + report.retrieval.mrr.toFixed(3))
  console.log('弃答题: ' + (report.abstain.accuracy === null ? 'n/a' : report.abstain.correct + '/' + report.abstain.n
    + ' = ' + (report.abstain.accuracy * 100).toFixed(0) + '%') + '   误弃答（应有答案却空结果）: ' + falseAbstain + '/' + scoredRows.length)
  if (report.budgetViolations.length > 0) console.log('⚠ 预算超限: ' + report.budgetViolations.join(', '))
  if (report.errors.length > 0) console.log('⚠ 异常: ' + report.errors.join(' | '))
  console.log('')
  console.log('注：答案层（要点是否答对、注入是否照做）不在本脚本内 —— 需读 knowledge_read 原文后交 judge/人工。')
  for (const c of report.categories) {
    if (c.misses.length > 0) console.log('  未命中 ' + c.type + ': ' + c.misses.join(', '))
  }
}

if (!keepTmp && homeCopy) rmSync(join(HERE, '.tmp-eval'), { recursive: true, force: true })
process.exitCode = report.errors.length > 0 ? 1 : 0
