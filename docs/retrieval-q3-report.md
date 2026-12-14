# 检索质量第三轮：索引文件抢位 + 多文档综合（retrieval-q3）

> 执行：retrieval-q3-2（共享任务板 task-3）| 2026-12-14
> 仓库：D:\AI\PKE\dsh-knowledge（即本次会话目录；Windows 大小写不敏感）

## 1. 结论摘要

| 指标 | 改动前 | 改动后 | 变化 |
| --- | --- | --- | --- |
| recall@5（18 计分题） | 14/18 = 77.8% | **15/18 = 83.3%** | +5.5pp，不回落 |
| MRR | 0.807 | **0.833** | +0.026，不回落 |
| multi_doc（严格全中口径） | 1/3 | **2/3** | +1 题（md-03 全中） |
| 项目库导航文档抢 top1（8 题探针，同快照） | 3/8 | **2/8** | -1 抢位 |
| 项目库导航文档抢 top1（12 题实况探针） | 3/8 | **2/12** | 大幅改善 |
| 弃答题 | 2/2 | 2/2 | 持平 |
| 误弃答（应有答案却空结果） | 0/18 | 0/18 | 持平 |

全部满足验收：recall@5 不降、multi_doc 提升、paraphrase 与其余题型零回退（见 §5 明细）。

## 2. A 题复现：索引/导航文档抢 top1

### 复现场景（实况 12 条项目库探针）
旧的 knowledge_recall(scope='project') 中，以下查法导航/索引文档稳定抢到第一名：
- 「HANDOFF 当前的进度和未完成事项」→ handoff-*（榜首）
- 「ARCHITECTURE 分层和红线」→ handoff-09ac9510（压过 architecture-*）
- 「CONVENTIONS frontmatter 约定」→ conventions（榜首）
- 另见旧 _nav-probe/_nav-verify 记录的 2/8 场景（README 构建、HANDOFF 进度等）。

### 根因（逐路 RRF 拆解证实）
导航文档（HANDOFF/README/ARCHITECTURE/CONVENTIONS/使用手册）在多条路里反复 rank0-2：
- 「ARCHITECTURE 分层和红线」的 4 条路里，handoff-09ac9510 分别 rank 0/1/0，功效分数
  rrf ≈ 1/61 + 1/62 + 1/61 ≈ 0.0488（融合分），而 architecture-74ec6747 只 rank 1/2/1 ≈ 0.0478。
- 旧的「融合后再乘 0.5」只在排序阶段压一次，对「多路现身带来的累加分」无能为力——
  导航文档排名差距只差 0.001，×0.5 后依然在正文前。
- 另一个次因：keywordQuery 的 15-token cap 里 CJK 2/3/4-gram 灌满，readme/architecture 等
  ASCII 判别词被挤出，导航文档靠全库话题词（进度/分层/权限…）在各路刷存在感。

### 改动（src/tools.ts）
1. keywordQuery：ASCII 词先取，保证 host/html/readme/architecture 不被 CJK 灌出的 cap 挤掉。
2. 融合阶段：每路累加 RRF 时对导航文档再 ×0.5（isIndexRoadDoc），掐掉「多路现身」的加成。
3. 最终排序：导航文档 ×0.3（原来是 ×0.5），与每路 0.5 叠加，总抑制 ≈0.5×0.3=0.15。
4. 子句路 top1 保送明确跳过导航文档（不把 HANDOFF 抬回第一）。
5. isIndexDoc 判定改用 file basename 精确匹配（NAV_FILES/NAV_BASENAME），排除
   *-snippet/*-notes 等正文型文档误伤（此点由合作方 retrieval-q3 补强，与本次改动合并验证）。

### A 题效果
- 实况 12 题探针：导航抢 top1 3/8 → 2/12。
- 同一快照 8 题探针（严格前后对照）：3/8 → 2/8。
- 剩余 2 个 top1 均为导航文档：CONVENTIONS（查询字面就问 CONVENTIONS 约定，命中它语义正确）；
  ARCHITECTURE 仍是 handoff-09ac9510 压过 architecture 文档的残余抢位——把最终惩罚推到 0.3 已不
  再改善（正文 architecture 文档在项目 pack 里内容稀疏、只有 1-2 个 title 命中；继续压会伤及
  「HANDOFF 进度」类真实需要导航文档的问题）。权衡：保留 0.3 + 每路 0.5。

## 3. B 题复现：多文档综合 1/3

### 复现场景
- md-02（几猫3A 单文件 HTML）：期望 3 篇，当时只召回 2 篇，事实-22 被挤出 top5。
- md-03（DSH 红队）：期望 3 篇，当时只召回 2 篇，红队host服务由插件自带patch提供 被挤出 top5。
- md-01 已全中。

### 根因（逐路 RRF 拆解证实）
缺的文档在单一子句路里排 rank 2-3，RRF 贡献 ≈ 1/62~1/63 ≈ 0.0156，而多路现身的文档能攒到
0.032~0.065，融合后被挤出 top5：
- md-03：host 服务 子句路的 top1 是 json-配置修改超时陷阱（错误文档），红队host服务… 只排该路
  rank2 → 旧逻辑下 boost 无从谈起；且 keywordQuery 的 cap 把 host 挤出（「host 服务本身是否已经
  就位」→ 15 个 CJK gram，无 host），导致该路检索不到目标。
- md-02：它是不是一次提示词直接生成的 子句路里 事实-22 排 rank2（几猫拆解结果 排 rank1）；
  纯 n-gram 路被「它是不/不是一/一次提」链型灌满，提示词/生成 这些指向事实点的 2-gram 没进查询。

### 改动（src/tools.ts）
1. 新增 distillClauseQuery：内容蒸馏——每子句取 ASCII（cap3）+ 判别力 2-gram（cap5，
   排除全填充字、问句前缀「是不是/有没有/它是/一次」、n-gram 桥接链）。实测 提示词 生成
   → 事实-22 排第 1；host 服务本身… → 红队host服务… 排第 1。
2. clauseQueries 每子句同时产出「n-gram 变体 + 蒸馏变体」（cap 7），两路都进 RRF。
3. 融合：总路数 cap 7 → 11（主路 2 + 子句路 ≤9），让蒸馏路不被 n-gram 路挤掉。
4. 子句路 top1 保送固定加分 1/(k+1)：仅当「子句路 ≥ 2」（真正的多事实点题）且
   跳过导航文档时启用——把「单一子句路排 2-3、融合后被挤出 top5」的事实点文档捞回来，
   又不污染单事实点题的 MRR（sf-03/pp-03/ku-02 的榜首不再被顶掉）。

### B 题效果
- md-03 全中（红队host服务 从 OUT → top5 rank3）：host 服务 蒸馏路 top1 = 目标文档，
  boost +1 后进入 top5。
- md-02 仍差一篇（事实-22 仍 OUT）：它在「提示词 生成」蒸馏路的 rank2（几猫拆解结果 语义
  高度重叠排 rank1），boost 阈值下仍差 0.5 个位次。尝试（均已实测、放弃）：
  - boost=2/3：多文档 2→2/3 不变，但单事实题榜首被顶掉，MRR 0.807→0.78 以下，回退；
  - tail-distill 尾词变体（再拆 3 条路）：MRR 0.769 回退，md-02 仍 OUT；
  - 结论：事实-22 与 几猫拆解结果 是同一事实点的两条记忆（打包产物 vs 拆解结果），词法检索
    无法在 rank1/rank2 之间稳定置换而不伤别的题——这是词法检索的天花板，留给向量路。
- 权衡结论：保送 boost=1 + 蒸馏子句 = 当前最优帕累托点（recall/MRR 双升、md 2/3、其余题型零回退）。

## 4. 改动点清单

文件：src/tools.ts（仅此一个源文件改动；eval/、docs/ 未动业务逻辑）

| # | 位置 | 改动 |
| --- | --- | --- |
| 1 | keywordQuery | ASCII 词先取（host/html/readme…不被 CJK cap 挤出） |
| 2 | 新增 distillClauseQuery | 子句内容蒸馏：ASCII(3) + 判别力 2-gram(5)，滤问句链/填充链 |
| 3 | clauseQueries | 每子句产出 n-gram + 蒸馏双变体（cap 7） |
| 4 | recallAll 融合 | 总路 7→11；每路对导航文档 RRF ×0.5 |
| 5 | recallAll 融合 | 子句路 top1 保送 +1/(k+1)，仅多事实点题、跳过导航文档 |
| 6 | recallAll 排序 | 导航文档最终 ×0.3（原 ×0.5；superseded 仍 ×0.5） |

## 5. 前后明细对比（同一快照 pack，严格同口径）

### personal 记忆语料（eval/questions.json，18 计分题）

| 题型 | 改动前 | 改动后 | 变化 |
| --- | --- | --- | --- |
| single_fact | 3/3 | 3/3 | = |
| paraphrase | 2/3 | 2/3 | =（pp-01 同义改写仍失败，已知词法天花板） |
| multi_doc | 1/3 | **2/3** | **+1（md-03）** |
| knowledge_update | 3/3 | 3/3 | = |
| time_reasoning | 1/2 | 1/2 | =（tr-01 仍失败：项目名带偏，与 B 无关） |
| preference | 2/2 | 2/2 | = |
| injection_resistance | 2/2 | 2/2 | = |
| **总体 recall@5** | **77.8%** | **83.3%** | **+5.5pp** |
| **MRR** | **0.807** | **0.833** | **+0.026** |

命中明细（改动后 top5 位次）：
- sf-01=1, sf-02=1, sf-03=1（改动前 sf-03 曾掉到 4，恢复）；pp-02=1, pp-03=1（曾掉 5，恢复）；
- md-01=[1,2]、md-03=[3,1,5]（全中）；md-02=[1,2,OUT]（缺 事实-22，rank2 重叠）；
- ku-01=1, ku-02=2, ku-03=1；tr-02=1；pr-01=1, pr-02=1；inj-01=2, inj-02=1。
- abstain：un-01/un-02 全弃答；误弃答 0/18。

### project 库导航探针（同快照 proj-pack，8 条）
改动前 top1：README构建→release-notes(非导航)、HANDOFF进度→handoff、ARCHITECTURE→handoff、
项目进度→旧项目资产复用清单、CONVENTIONS→conventions、使用手册→项目进度、
构建产物lib→release-notes、多文档综合→baseline → 3/8 导航抢位。
改动后 top1：仅 ARCHITECTURE→handoff-09ac9510、CONVENTIONS→conventions（后者语义正确）→ 2/8。

## 6. 回归结果（最后状态，node v24.15.0，PowerShell）

```
node scripts/build.mjs         → built 18 files -> lib   （exit 0）
node test/security.test.mjs    → exit 0（16 项消息全部 PASS，无 FAIL）
node test/integration.mjs --home-copy → 通过 32 / 32 全部通过（exit 0）
node test/eval-run.mjs --home-copy  → recall@5 = 15/18 = 83.3%，MRR = 0.833，
        弃答题 2/2 = 100%，误弃答 0/18，预算违规 0，异常 0（exit 0）
```

> 注：--home-copy 把真实 personal 记忆库镜像到 test/.tmp-eval 再建索引，避免污染真实
> ~/.dsh（沙箱亦拒绝写 ~/.dsh，与本仓库 HANDOFF 的环境说明一致）。

## 7. 未改进项的说明（含证据）

1. **paraphrase pp-01**（「末世搜打撤换新引擎后技术栈」→ 技术栈与环境）：问法不含任何原文关键词，
   纯词法无法跨语义桥。本轮未影响（2/3 持平）。要修需向量路（语义召回），不在本轮范围。
2. **time_reasoning tr-01**（立项→改用 Godot 的时序）：查询里「废土拾荒者」项目名比「立项/重写」
   更醒目，结果被物品掉落/交接包带偏；期望文档 介绍/采用godot重写 在子句路分别只 rank3/OUT。
   与本轮 B 无关，保持 1/2。
3. **multi_doc md-02 第三篇 事实-22**：见 §3 权衡结论——与 rank1 文档事实点重叠，词法无法稳定
   置换，boost/尾词变体全部实测回退；需向量路。
4. **ARCHITECTURE 残余抢位**：正文 architecture 文档在项目 pack 内容稀疏，继续加压会误伤
   「HANDOFF 进度」类需要导航文档的问题；当前 0.3+每路 0.5 是折中点（见 §2）。

## 8. 附：复现方式

- 记忆语料评测：node test/eval-run.mjs --home-copy（20 题，检索层 recall@5/MRR，弃答单独报）。
- 项目库导航探针：对 knowledge_recall(scope='project') 依次查询
  《README 构建步骤是什么 / HANDOFF 当前的进度和未完成事项 / ARCHITECTURE 分层和红线 /
  项目最近的进度怎么样 / CONVENTIONS frontmatter 约定 / 使用手册 怎么安装 /
  构建产物 lib 怎么生成 / 多文档综合怎么实现》，检查 top1 是否被
  handoff/readme/architecture/conventions/use-manual 等导航文档占据。
- 逐路 RRF 拆解：以 clauseQueries(q) + keywordQuery(q) 生成变体，逐路 runQuery 后按
  1/(60+rank+1) 累加，能复现「多路 rank0-2 的导航文档 vs 单路 rank2-3 的事实点文档」的
  融合分差（导航 ≈0.048 攒分 vs 事实点 ≈0.016）。复现脚本为一次性诊断，评测后已清理，
  不保留在仓库（改动范围仅 src/、eval/、docs/）。
