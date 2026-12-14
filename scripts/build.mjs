#!/usr/bin/env node
/**
 * 构建脚本：把 src/**\/*.ts 用 Node 原生类型剥离转成 lib/**\/*.js。
 * 为什么需要它：DSH 插件从 profile 的 node_modules 加载，Node 拒绝在 node_modules
 * 下做 TypeScript 类型剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），
 * 所以发布形态必须是 JS 产物；本地开发仍可直接跑 src。
 */
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, relative, dirname } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'

const SRC = 'src'
const OUT = 'lib'

async function walk(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p))
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** './x.ts' -> './x.js'，兼容 import/export from 与动态 import()。 */
function rewriteSpecifiers(code) {
  return code
    .replace(/(\bfrom\s*['"])(\.[^'"]+)\.ts(['"])/g, '$1$2.js$3')
    .replace(/(\bimport\s*\(\s*['"])(\.[^'"]+)\.ts(['"])/g, '$1$2.js$3')
}

const files = await walk(SRC)
let n = 0
for (const file of files) {
  const code = await readFile(file, 'utf8')
  const js = rewriteSpecifiers(stripTypeScriptTypes(code, { mode: 'transform' }))
  const dest = join(OUT, relative(SRC, file).replace(/\.ts$/, '.js'))
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, js, 'utf8')
  n += 1
}
console.log('built', n, 'files ->', OUT)
