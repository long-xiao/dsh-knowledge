# dsh-knowledge 发布前残留清理清单（只盘点，不删除）

> 生成时间：2026-12-14 13:14（Asia/Shanghai）  ·  性质：**只读盘点**，未执行任何删除操作
> 扫描范围：`D:\AI\PKE` 顶层 + `D:\AI\PKE\dsh-knowledge` 内部  ·  执行：cleanup-audit-2（task-2）

## 1. 确认口径（绝不删除）

- **Docker 相关**（用户另一项目镜像，约 161 GB）：不盘点、不删除；
- **用户业务项目目录**：Arke、Arke-app、game、game-godot、clip_v2、clip_v3、clip-ppt、交付、obsidian-backup-20261207、work、积累、data、models、姓名-学号、张三-20230001、bsod 等（业务/作业/数据目录，仅列出顶层，内部未展开）；
- **dsh-knowledge 正式文件**：src、lib、test（正式测试文件）、eval、docs、scripts（正式脚本）、configs、ARCHITECTURE.md、HANDOFF.md、README.md、REVIEW.md、REVIEW-RESULT.md、NOTICE、LICENSE、package.json、tsconfig.json、cordis.patch.yml；
- **运行中的 DSH 状态目录**：`.dsh-kb`（本地知识库 sqlite，8.25 MB，删除将丢失知识库数据）、`.git`（PKE 仓库）。

## 2. 扫描方法

- 顶层清单：`Get-ChildItem -Force D:\AI\PKE`；目录大小：`Get-ChildItem -Recurse -Force -File | Measure-Object Length -Sum`；最近修改取目录内文件的最大 LastWriteTime；
- git 跟踪状态：`git -C D:\AI\PKE ls-files`（70 个已跟踪路径）与 `git check-ignore -v`；
- **git 跟踪结论**：`dsh-knowledge` 位于 PKE 仓库工作树内（`git rev-parse --show-toplevel` = `D:/AI/PKE`），但 **dsh-knowledge 下 0 个路径被上层仓库跟踪**；盘点出的全部残留均 **未被 git 跟踪**；其中 `.pytest_cache/`、`.venv/` 被 `.gitignore` 显式忽略，其余为未忽略的 untracked 文件。

## 3. 残留清理清单

### A. PKE 顶层 · 临时/验证目录

| 路径（D:\AI\PKE\…） | 类型 | 大小 | 最近修改 | 是否 git 跟踪 | 删除风险 | 建议（可删/保留及理由） |
|---|---|---|---|---|---|---|
| `.dsh-verify5` | 目录 | 3.20 KB | 2026-12-12 17:12 | 未跟踪 | 低 | **可删（已消失）**：DSH 验证 profile/storage 残留（含 .credentials.yaml）。**扫描期间（13:04→13:14）已被外部移除**，无需再处理 |
| `.dsh-verify6` | 目录 | 3.20 KB | 2026-12-12 17:18 | 未跟踪 | 低 | **可删（已消失）**：同 .dsh-verify5，验证残留，同样已在扫描期间被移除 |
| `.pnpm-store` | 目录 | 8.00 KB | 2026-12-12 17:12 | 未跟踪 | 低 | **可删**：pnpm 验证用 store（仅 v11 缓存目录），内容可重建 |
| `.pytest_cache` | 目录 | 7.26 KB | 2026-10-28 15:24 | 忽略 (gitignore) | 低 | **可删**：pytest 缓存，可再生；已列入 .gitignore |
| `.serena` | 目录 | 610.42 KB | 2026-11-04 16:17 | 未跟踪 | 中 | **可删（若已停止使用 Serena 工作流）**：AI 助手的 cache/memories/project.yml；若还需记忆可先备份 project.yml |
| `.tools` | 目录 | 53.17 MB（kb-sieve 1.27MB / **kbtest 37.41MB,3146 文件** / pylibs 14.20MB / sqlitevec 283KB） | 2026-12-14 10:45 | 未跟踪 | 中 | **可删（发布后）**：dsh-knowledge 开发/验证期工具缓存与测试语料 kbtest；删除前确认无运行中会话依赖 .tools |
| `.trellis` | 目录 | 6.52 KB | 2026-12-14 09:33 | 未跟踪 | 中 | **保留（或备份后删）**：trellis 决策/笔记（decisions+notes），可能与插件测试/用户记忆相关；本目录即 test/backup-trellis-* 的来源 |
| `.fde-whitepaper-source` | 目录 | 236.41 KB | 2026-12-12 16:22 | 未跟踪 | 低 | **可删（如白皮书已产出）**：白皮书源材料（full_text.txt/grounding.json/metadata.json）；如仍需引用建议压缩归档代替删除 |
| `.pylibs` | 目录 | 3.75 MB | 2026-12-12 15:34 | 未跟踪 | 中 | **可删（低优先）**：本地 python 库（pypdf），`pip install` 可重建；若 DSH 运行时依赖则保留 |
| `.venv` | 目录 | **3.61 GB** | 2026-11-04 14:45 | 忽略 (gitignore) | 低（如已停用） | **可删（最大可释放项）**：PKE Python 虚拟环境，可重新创建（pip install 重建）；删除前确认 PKE 不再开发运行 → 释放约 3.61 GB |
| `.agents` | 目录 | 1.09 MB | 2026-12-12 16:22 | 未跟踪 | 高 | **保留**：DSH agent 工作区（skills + worktrees）；其中已完成任务的 worktree `dsh-92cc17a6-0c3d` 可在 git 确认无漂移后单独清理 |
| `.dsh-kb` | 目录 | 8.25 MB | 2026-12-14 13:05 | 未跟踪 | 高 | **保留（绝不删）**：DSH 本地知识库运行数据（kb.sqlite + build_state.json） |
| `.pptx-build-32932-*`（×6） | 目录 | 0 B（空，6 个） | 2026-12-07 11:30 | 未跟踪 | 无 | **可删**：PptxGenJS 构建临时目录，已空 |
| `_handoff` | 目录 | 436.07 KB | 2026-12-09 09:12 | 未跟踪 | 中 | **保留（交接文档）**：含 HANDOFF.md/启动说明.md 等 90 个交接文件；确认交接完成后可归档 |
| `_hw_media` | 目录 | 1.38 MB | 2026-12-07 11:02 | 未跟踪 | 中 | **保留**：作业插图（image1-3.png），属作业产物 |
| `_purge_dl` | 目录 | 1.96 MB | 2026-12-03 09:14 | 未跟踪 | 低 | **可删**：`dsh-purge-community-1.7.26.tgz` 安装包，安装后可再下载 |
| `_temp` | 目录 | 0 B（空） | 2026-12-07 08:47 | 未跟踪 | 无 | **可删**：空目录 |
| `_tmp_session` | 目录 | 962.01 KB | 2026-12-08 11:24 | 未跟踪 | 低 | **可删**：会话转储（digest.txt + s.jsonl），诊断用临时数据 |
| `null` | 文件（符号链接→NUL） | 0 B | 2026-12-09 15:22 | 未跟踪 | 低 | **可删**：Windows 下误生成的 NUL 符号链接，无用途 |

### B. PKE 顶层 · 临时/验证文件

| 路径（D:\AI\PKE\…） | 类型 | 大小 | 最近修改 | 是否 git 跟踪 | 删除风险 | 建议（可删/保留及理由） |
|---|---|---|---|---|---|---|
| `.tmp-*`（23 个文件：.tmp-asar-*.mjs/json、.tmp-session-*.jsonl×3、.tmp-desktop-runtime.json、.tmp-log*.mjs 等） | 文件组 | 11.13 MB | 2026-12-08 ~ 16:21 | 未跟踪 | 低 | **可删**：DSH 调试/诊断临时文件（asar 扫描、会话 jsonl、日志探测），已过 6 天无引用 |
| `.codex-*`（6 个）+ `.oauth-*.json`（2 个）+ `.deviceauth-*`/`.final-verify.txt`/`.login-live.txt`/`.custom-provider-test.txt` 等 | 文件组 | 合计 14.6 KB（12 个） | 2026-11-27 ~ 11-30 | 未跟踪 | 中 | **可删（敏感）**：含 codex/oauth/deviceauth **认证与令牌测试输出**，属敏感残留；删除前确认无凭据外传需求，建议彻底删除而非归档 |
| `deepseek-harness-0.2.2-rc.5-win-x64.exe` | 文件 | **299.59 MB** | 2026-12-05 10:36 | 未跟踪 | 低 | **可删**：DSH 安装包，当前 DSH 已在运行（已安装），安装包可再生 → 释放约 286 MB |
| `test-bypass.py` / `test-reader.js` | 文件 | 1.08 KB / 1.8 KB | 2026-11-10 | 未跟踪 | 低 | **可删**：一次性测试脚本 |
| `x5.pptx` / `x8.pptx` | 文件 | 30.6 KB / 40.1 KB | 2026-10-26 | 忽略 (gitignore) | 低 | **可删**：演示构建产物，已列入 .gitignore |

### C. PKE 顶层 · 作业/业务相关（保留边界，仅记录不入删除建议）

| 路径（D:\AI\PKE\…） | 类型 | 大小 | 最近修改 | 是否 git 跟踪 | 删除风险 | 建议（可删/保留及理由） |
|---|---|---|---|---|---|---|
| `_*.py/_*.cjs/_*.png` 顶层脚本（112 个：_make_report*.py、_shot*.cjs、_clip_*.py、复现图 png 等） | 文件组 | 2,067.96 KB | 2026-12-07 ~ 12-08 | 未跟踪 | 中 | **保留（谨慎）**：Transformer 复现/作业生成脚本与配图，与「张三-20230001」作业包关联；建议迁入作业目录归档，而非删除 |
| 4 篇论文 PDF（DETR/ViT/CLIP/AttentionIsAllYouNeed） | 文件组 | 20.36 MB | 2026-12-07 | 未跟踪 | 低 | **保留（或可删）**：论文原文件，可再下载；作业中反复引用，保留更稳妥 |
| 报告_*/复现图_*/改进图_*.docx/pptx/png、张三-20230001.zip、名单汇总.xlsx、data.json、build.py、clip_v2_build.py、卸载GameViewer虚拟显示器.ps1、AGENTS.md、.env（密钥，勿动） | 文件 | — | 2026-10 ~ 12 | 未跟踪 | 高 | **保留**：作业交付/构建脚本/环境配置；.env 含密钥配置，绝不删除 |

### D. dsh-knowledge 内部残留

| 路径（D:\AI\PKE\dsh-knowledge\…） | 类型 | 大小 | 最近修改 | 是否 git 跟踪 | 删除风险 | 建议（可删/保留及理由） |
|---|---|---|---|---|---|---|
| `node_modules` | 目录 | 816.7 KB（@deepseek-ai/dsh-tools + fflate） | 2026-12-12 15:54 | 未跟踪 | 低 | **可删**：依赖可 `pnpm install` 重建；发布包应不含 node_modules |
| `test/backup-*`（backup-trellis-* ×19、backup-doc-* ×2、backup-src-* ×1） | 目录组 | 131.40 KB（103 文件） | 2026-12-12 ~ 12-14 | 未跟踪 | 低 | **可删（主文件已入库）**：测试过程中自动备份的旧版本（README/ARCHITECTURE/HANDOFF/tools.ts 等），正文已在正式文件；注意扫描期间 backup-trellis 仍在增长，**建议待测试完全停止后再删** |
| `test/_idx-check.mjs`、`_nav-probe.mjs`、`_nav-verify.mjs`、`_proj-idx.mjs`、`_proj-idx2.mjs` | 文件组 | 13.1 KB | 2026-12-14 11:21 ~ 11:24 | 未跟踪 | 低 | **可删**：一次性导航/索引验证探测脚本（`_` 前缀临时脚本，非正式测试） |
| `configs` / `eval` / `lib` / `scripts` / `src` / `docs` / `test`（正式文件） | 目录 | 见下注 | — | 未跟踪 | 高 | **保留（正式文件）**：src 231KB/18 文件、lib 189KB/18 文件、eval 17KB/3 文件、scripts 30KB/3 文件、configs 1.4KB、docs 18KB/2 文件、test 240.8KB/108 文件（含正式测试与 README） |

## 4. 总可释放空间估算

| 档位 | 包含项 | 合计 |
|---|---|---|
| 高置信可删 | .venv 3.61GB + deepseek-harness exe 285.7MB + .tmp-* 11.1MB + .pytest_cache/.pnpm-store 15KB + _temp/_tmp_session 0.94MB + .codex/.oauth 14.6KB + node_modules 0.8MB + test/backup-* 0.13MB + test/_* 13KB + .pptx-build-* 0 + .dsh-verify5/6 6.4KB（已消失） | **约 3.92 GB** |
| 中置信可删（工具缓存） | 上 + .tools 53.17MB + .pylibs 3.75MB + .serena 0.6MB + _purge_dl 1.96MB + .fde-whitepaper-source 0.23MB | **约 3.98 GB** |
| 谨慎（迁移代替删除） | 上 + 顶层 _* 脚本组 2.06MB + 4 篇 PDF 20.36MB | 约 4.0 GB（不建议删，建议归档） |

**结论：可直接释放约 3.9 GB（不含 Docker 161GB、不含业务目录）**；若连同工具缓存一起清理可到约 4.0 GB。

## 5. 未覆盖边界与注意事项

- **不小、不删**：Docker 镜像（用户另一项目，约 161 GB）、所有用户业务/作业目录（Arke、game、clip_v2、交付、obsidian-backup-20261207、work、积累、data、models 等）内部未展开盘点；
- **扫描为快照**：扫描期间（13:04→13:14）环境在并发变动——`.dsh-verify5/6` 被外部移除（非本盘点执行）；`test/backup-trellis-*` 由 19 个增至 20 个（大小相应增长）；`docs/` 下新增 `RELEASE-PLAN.md`（约 12.5 KB）等发布文档（并发发布准备新增，属正式文档，保留）。**勘误**：扫描中途一度观察到「与 dsh-knowledge 内容一致的发布暂存副本」，经字节级核验（Get-Item FullName 与 UTF-8 字节名一致），那实为同一目录在工具输出中的名称显示差异，**不存在第二个副本目录**；表中大小/时间为快照值；
- **git 跟踪事实**：PKE 仓库（顶目录即 D:\AI\PKE）跟踪 70 个路径（.env.example、.gitignore、docs/* 11 个中文 md、alembic.ini、deploy、evals、migrations、pyproject.toml、requirements、scripts、src、tests）；`dsh-knowledge` 及表内所有残留均未被跟踪；若发布后希望留档，建议为 dsh-knowledge 单独建仓或加入上层 .gitignore；
- `.env`（1215 B）为配置/密钥文件，保留；`.codex-*`/`.oauth-*` 含认证输出，删除建议优先处理；
- 删除前建议：先停掉正在运行的测试/DSH 会话，再按 C→B→A 顺序执行（经人工确认后）。

---
*本清单仅盘点，未执行任何删除；所有路径与大小均可复核。*