# dsh-knowledge 整体架构

> 唯一真源：本文件（`D:/AI/PKE/dsh-knowledge/ARCHITECTURE.md`）。个人知识库里存有同一份内容的镜像条目，
> 供**任何工作区**的会话检索阅读。**改动架构后必须同时更新两处**（见文末「变更流程」）。

## 1. 一句话

把「项目知识」和「个人记忆」都写成 Markdown（真源），用 SQLite FTS5 建派生索引（可随时重建），
以 DSH 插件的四个工具按需检索（pull），全程本地、零常驻、无向量、检索时不调模型。

## 2. 分层（自上而下）

```
DSH 宿主进程
  └─ 插件入口 src/index.ts   (name/inject=['tools'], apply)
       └─ 工具层 src/tools.ts   knowledge_recall / knowledge_read / knowledge_remember / knowledge_ingest
            ├─ 安全层 src/security.ts + src/audit.ts   脱敏 · 注入检测 · untrusted 包裹 · 审计
            ├─ 检索层 src/query.ts + src/tokenizer.ts  FTS5 BM25 · CJK 2/3/4-gram · 多变体 RRF · 弃答闸门
            ├─ 渲染层 src/format.ts                    预算截断(≤max_chars) · 出处/可信度标注
            ├─ 索引层 src/library.ts + src/lock.ts + src/meta.ts   扫描 · 增量 · 加锁 · 自愈 · trust 侧车
            └─ 索引内核 src/build.ts + src/db.ts + src/extract.ts + src/heading.ts + src/skill-md.ts
                 └─ 产物 <packRoot>/{references/, kb.sqlite, build_state.json, manifest.json}
```

## 3. 两类真源与三条作用域规则

| 作用域 | 真源位置 | 是否进 Git | 索引产物 | 可见范围 |
| --- | --- | --- | --- | --- |
| project | `<工作区>/.trellis/`、`<工作区>/docs/`、工作区根目录散落 md、`<工作区>/dsh-knowledge/`（自动） | 是 | `<工作区>/.dsh-kb/project` | 仅该工作区 |
| personal | `~/.dsh/trellis/memory/`（含 `~/.dsh/memory/memories/` 只读来源） | 否 | `~/.dsh/trellis/packs/personal` | **所有工作区** |

规则：
1. **跨工作区/跨项目**的结论必须写 personal（否则换文件夹就查不到）。
2. **单项目内部**的文档写进该项目 `.trellis/` 或 `docs/`。
3. project 根 = **当前会话的工作目录**（DSH workingDirectory 服务），**不是宿主进程 cwd**。

## 4. 数据流

### recall（检索）
```
query → sanitizeQuery(丢注入句) ─┐
        keywordQuery(同分词器降级) ├→ 每库 runQuery(FTS5) → 结果按 RRF(k=60) 融合
        clauseQueries(子句拆分,≥2子句时加入, ≤11路) ┘   （score = RRF 融合分,越大越相关）
    子句路「区分度」加权 w=1+2.5·(1-|s2|/|s1|)：第2名越弱、子句越有指向性，权重越大
    子句保送：top1 保送；末位子句（「是不是/有没有」类）保送到第 3 名
→ 索引/导航类文件降权 ×0.5 (含 handoff/agents/architecture/deploy/conventions/review/使用手册 等导航文档) → 被取代条目降权 ×0.5 → 弃答闸门(长问题且覆盖≤4词→弃答) →
→ format 渲染（≤max_chars，带 ref、trust、以及 src: 源文件绝对路径）
```

### read（精读）
`ref = docId:行号` → 找含该 docId 的库 → runRead 读 ±20 行 → 过滤独立 `---`、元数据键、生成头「## 统计」、开头空行。

### remember（写入）
```
stripHidden → redactSecrets(16 类) → detectInjection →
闸门: trust=untrusted 或 命中注入 且未 confirmed=true → 拒绝并写审计
→ 建 frontmatter(id/type/trust/createdAt/title/supersedes) → 内容哈希去重(.dedup.json，命中且文件仍在则跳过)
→ 写入 <工作区>/.trellis/notes 或 ~/.dsh/trellis/memory → appendAudit → ensureLibrary 增量索引
```

## 5. 源码职责（src/，18 个文件）

| 文件 | 职责 | 可改注意 |
| --- | --- | --- |
| index.ts | 插件入口；注入 tools/webServer；注册自检路由 `/plugins/dsh-knowledge/self-check` | 别在此做业务逻辑 |
| tools.ts | 四个工具（含网页剪藏）、作用域选择、RRF 多路融合(含子句路)、弃答闸门、remember/ingest 闸门 | **项目根必须取 workingDirectory；融合后按 RRF 分排序,勿用 BM25 重排** |
| security.ts | 16 类密钥脱敏、注入检测、untrusted 包裹 | 放宽规则会降安全 |
| audit.ts | 追加式审计 JSONL（remember/reject） | 只追加不改写 |
| query.ts | FTS5 检索与打分、行匹配、密度 | 来自 kb-sieve，改动需回归多文档题 |
| read.ts | read 引擎；knowledge_read 精读 ±20 行 | 来自 kb-sieve 派生 |
| tokenizer.ts | CJK 2/3/4-gram + ASCII 词 + 停用词 | 检索与索引必须同源 |
| format.ts | 渲染与预算截断（标记也计入） | 任何输出都必须 ≤max_chars |
| library.ts | 扫描、默认库、ensureLibrary 增量、损坏自愈、extraRoots | 扫描范围收窄是既定决策 |
| lock.ts | 跨进程构建锁（父目录 + pack 内双层） | 构建会 rm packRoot，靠父锁互斥 |
| meta.ts | trust 侧车 doc_meta.json（frontmatter 优先，/sources/、/inbox/、source- 前缀兜底） | |
| build.ts / db.ts | 索引内核（kb-sieve 派生）：references、kb.sqlite、build_state | 增量四态必须收敛 |
| extract.ts | md/txt/docx/pdf → Markdown | 新增格式在此扩展 |
| heading.ts / skill-md.ts / constants.ts | 标题识别、技能包生成、常量 | |
| ingest/url.ts | 网页抓取 → untrusted 笔记 | **已挂为 knowledge_ingest 工具**（仅 http/https，拒绝回环/私网 → SSRF 防护；落盘需 confirmed=true） |

## 5.1 输出契约（模型可见）

每条命中固定四行以内：
```
[i] 标题  —  文件名:行号  (trust)     ← trust 为 trusted/untrusted/已被取代标记
    行号| 正文片段（元数据与生成头已过滤）
    ref: docId:行号                ← knowledge_read 用
    src: <源文件绝对路径>            ← 回答“存在哪里”用；来自 manifest.json
```
`src:` 的意义：沙盒 worker 的“用户主目录”可能与 DSH 宿主不同，模型不要用 `os.homedir()` 猜 `~/.dsh`，
要位置就用这里的绝对路径。

## 6. 索引产物里的辅助文件

| 文件 | 作用 |
| --- | --- |
| `kb.sqlite` | docs 表 + doc_fts（外部内容 FTS5）+ line_text/line_fts/line_rowmap 行级索引 |
| `references/<docId>/doc.md` | 原文副本，行号基（ref 的行号指向它） |
| `build_state.json` | 内容指纹与四态增量依据 |
| `doc_meta.json` | docId → trust/kind 侧车 |
| `.supersede.json` | 旧条目 → 新条目映射（recall 标 `[已被取代]` 并降权） |
| `.dedup.json` | 内容哈希 → 文件路径（remember 去重；命中前会校验文件仍存在） |
| `.build.lock` / `.<skill>.build.lock` | 构建互斥 |
| `audit/.audit.jsonl` | 审计日志 |

## 6.1 知识库「全文镜像」类条目的维护规则

个人库里「整体架构镜像」这类**数千字全文副本**，只允许保留**最新一份**：
同步镜像后必须删除被取代的旧文件，不能只依赖 `supersedes` 降权。

原因（实测）：每次同步都会新增一份全文副本，旧副本仅被 ×0.5 降权、仍参与打分；
7 份副本同时在各类查询里抢位（实测 md-02 的 top10 里占了 2 个），把真正的答案文档
挤出 top5，使已命中的检索题变成 miss（recall@5 94.4% → 88.9%）。删除旧副本后恢复。

配套代码侧防御（v0.3.0+）：`NAV_META` 规则会把「`YYMMDD-架构-…`/`归档-…`/`决策-…`/
`规则-…`」这类中文元文档在**路内**降到 0.25、在最终排序再 ×0.5，降低它们抢位的破坏力，
但**不能替代删除旧副本**。

## 7. 红线（改动前必读）

1. **不做自动注入**：不注册 pre-step hook、不改系统提示词。常驻成本只允许工具 schema（当前 4 个：recall/read/remember/ingest）。
2. **Markdown 是账本，索引是派生物**：不得把唯一数据写进 SQLite。
3. **project 根取会话工作目录**，禁止用 `process.cwd()`。
4. **插件从 `lib/` 加载**：改 `src/` 后必须 `node scripts/build.mjs`，否则等于没改。
5. **工具用原生 `ctx.tools.register`**，不要用 `defineTool`（后者走 schemastery DSL，会拒绝标准 JSON Schema）。
6. **不新增第三方运行时依赖**（除 kb-sieve 带来的 fflate）；只用 `node:` 内置模块。
7. **任何工具输出必须 ≤max_chars**（含截断标记与附加提示）。
8. **写入必过闸门**：脱敏 → 注入检测 →（untrusted 需 confirmed）→ 去重 → 审计。
9. **不做向量检索**（接口可留，实际未接）；不做自动蒸馏、不做知识图谱。
10. **project 库不扫整仓**：只扫 `.trellis/`、`docs/`、根目录散落 md、`dsh-knowledge/`。

## 8. 已知限制

- 多文档综合题 **3/3**（md-01/md-02/md-03 全中）。关键手段：子句路「区分度」加权（w=1+2.5·(1-|s2|/|s1|)）+ 末位子句保送到第 3 名——它们在 2026-12-14 把 recall@5 从 88.9% 提到 **94.4%**（17/18，唯一未中为词法天花板的 tr-01）。
- 无跨工作区读取：沙盒只允许访问会话工作区，故跨文件夹知识必须进 personal（或加 extraRoots 于同一工作区）。
- 视频/音频转写、OCR、CSV/JSON 摘要均未实现（`ingest/url.ts` 已挂为 knowledge_ingest）。
- 中文依赖 CJK n-gram，同义改写仍可能漏；弃答闸门阈值（覆盖≤4）只对长问题生效。

- **tr-01（时间推理）是当前唯一未解的评测题**，根因有两层：① `keywordQuery` 的 15-token 上限被长实体名的 n-gram 碎片占满（「废土拾荒者」一个词就产生 9 个碎片），「重写/改用/先后顺序」等意图词被挤出上限而**从未进入查询**；② 答案文档只含意图词、不含实体名，因此除非意图路能压过 8 条子句路的累积，否则进不了 top5。
  另有一个易被误判为"算法退化"的原因：**知识库里的全文镜像堆积**（多份架构镜像同时参与检索）会挤掉答案文档，删除旧副本即可恢复——排查排序问题前先确认库里没有重复的全文副本。

已实测无效的方案（勿重复尝试）：覆盖率重排（答案文档 coverage=0）、MMR 多样性填空（14/18，伤 pp-01/md-03）、提高子句权重（伤 ku-02）、加深保送 k5/k8（伤 sf-03/md-03）、全局实体剔除路（md-02 掉）、子句 Jaccard 去重（md-02 掉，事实-22 恰好依赖那对重复子句）、n-gram 冗余折叠（16/18 或 15/18）、顺序意图路+保送（16/18）。彻底解决需语义/向量检索，与红线 9 冲突；可行性、代价与三种方案已评估，见 `docs/VECTOR-EVAL.md`（结论：技术上可行，但需 Ollama 常驻 + 274MB 模型，建议默认不做或做成可选开关）。

## 9. 变更流程

```
改 src/*.ts → node scripts/build.mjs → 跑测试 → 更新本文件 + 个人库镜像 → 重启 DSH 验证
```

测试与验证：
```bash
cd D:/AI/PKE/dsh-knowledge
node test/security.test.mjs            # 51
node test/library.test.ts              # 21
node test/index.test.mjs               # 13(+3 skip)
node test/integration.mjs --home-copy  # 32
node test/eval-run.mjs --home-copy     # recall@5 与弃答
```

配置：插件行在 `cordis.patch.yml`；改 `~/.dsh` 下任何配置前先备份，改完需用户重启 DSH。

## 10. 相关文档

- `HANDOFF.md`：当前进度、未完成项、续接说明
- `REVIEW-RESULT.md`：交付审核与已知限制
- `docs/CONVENTIONS.md`：目录、命名、frontmatter、trust 契约
- `NOTICE`：基于 omdsh-dev/dsh-kb-sieve（Apache-2.0）的修改声明
- 工作区 `AGENTS.md`：入口与常用命令
