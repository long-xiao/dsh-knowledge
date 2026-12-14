# 进度存档（2026-12-14 · 模型切换交接点）

> 本文件是「审核 + 分发准备」阶段的中途存档，供切换 AI 模型后直接接力。
> 配套文档：REVIEW-SUMMARY.md（完整审核记录）、RELEASE-NOTES.md（发布形态评估）、ARCHITECTURE.md（架构真源）。

## 一、当前进度：审核与修复已全部完成，评测基线已稳定

| 阶段 | recall@5 | MRR | multi_doc |
|---|---|---|---|
| 原始基线 | 72.2%（13/18） | 0.615 | 0/3 |
| RRF 排序修复 | 77.8% | 0.807 | 1/3 |
| **当前（并行增强 + 全部修复）** | **83.3%（15/18）** | **0.833** | **2/3** |

- 全量回归零失败：typecheck ✅ / build 18 files ✅ / security 51/51 ✅ / library 21/21 ✅ / index 16/16 ✅ / integration 32/32 ✅
- 剩余未中 3 题（词法天花板，非 bug）：pp-01 同义改写（无关键词重叠）、md-02（缺「事实-22」，保送会伤 paraphrase 未加深度）、tr-01 时间推理（项目名带偏）

## 二、本阶段已完成的修复（详细见 REVIEW-SUMMARY.md）

1. isIndexDoc 误伤 agents-md-snippet → file basename 精确匹配为主
2. tools.ts 并行叠加版类型错误（typeof rv）→ 显式类型
3. tsconfig 自包含（去 deepseek-harness 外部引用）→ typecheck 可独立跑
4. package.json peer deps 标记 optional（对齐官方插件）→ npm install 不挂
5. cordis.d.ts shim + ToolArgs 类型 → typecheck 全绿
6. REVIEW-RESULT 过时数字/矛盾限制 → 全更新
7. 全文档基线统一为 83.3% / 0.833
8. eval/BASELINE.md 补第五、六轮记录
9. 知识库架构镜像与真源 0 diff（db7508）

## 三、GitHub 分发（已完成，原待办已全部闭环）

原「等用户 3 个决策」已全部解决：

| 决策项 | 结果 |
|---|---|
| git 身份 | ✅ 复用 xiaolong 身份（git config --local） |
| 仓库名+可见性 | ✅ `dsh-knowledge`，private |
| gh 凭据 | ✅ 使用已存在的 gh keyring 登录（账号 long-xiao，通过 GH_CONFIG_DIR 读取） |

执行结果（详见第六节）：main 已推送、tag v0.1.0、Release 已发布。

## 五、本地 Git 仓库状态（2026-12-14 已完成）

| 项 | 状态 |
|---|---|
| git init | ✅ main 分支,独立仓库(嵌套于 PKE 大仓,不影响) |
| 首次提交 | ✅ `9a14347` chore: initial release 0.1.0(70 文件 / 17025 行) |
| 版本 tag | ✅ `v0.1.0`(附注 tag) |
| 工作区 | ✅ 干净(产物已由 .gitignore 排除) |

### ⛔ 唯一阻塞:GitHub 凭据
- `gh auth status` = 未登录;无 SSH 私钥;无 GH_TOKEN 环境变量
- 需要用户二选一:
  1. 在终端运行 `gh auth login`(浏览器确认),完成后我执行 `gh repo create dsh-knowledge --private --source=. --push`
  2. 提供 GitHub PAT(repo 权限),我执行 `gh auth login --with-token`



### ✅ 克隆可用性验证（2026-12-14，模拟别人 clone 后）
- `git clone` 本地仓库 → 70 文件，无 node_modules/垃圾（.gitignore 生效）
- 克隆目录内 `node scripts/build.mjs` → ✅ built 18 files（构建自包含，不需原 node_modules）
- 克隆目录内 `npm pack --dry-run` → ✅ 42 文件 / 144.1 kB / 483.9 kB unpacked
- 克隆目录内 `node test/security.test.mjs` → ✅ 51/51

结论：推上 GitHub 后，别人 clone 下来**无需 npm install 即可 build + 跑单测**（fflate 是唯一运行依赖，已在 package.json dependencies）。


## 六、GitHub 分发完成（2026-12-14）

| 项 | 结果 |
|---|---|
| 远程仓库 | ✅ https://github.com/long-xiao/dsh-knowledge （private） |
| main 分支 | ✅ b95eee3 已推送 |
| tag v0.1.0 | ✅ 已推送（指向 9a14347） |
| GitHub Release | ✅ v0.1.0 已发布（附发布说明） |
| 仓库描述 | ✅ 已设置 |
| 凭据方式 | gh keyring 登录（账号 long-xiao），沙盒通过 GH_CONFIG_DIR 读取 |
| 网络 | git/gh 走代理 127.0.0.1:7890 |

安装方式：
```bash
dsh plugin --profile <profile> add https://github.com/long-xiao/dsh-knowledge
```

至此，审核 + 修复 + 分发全部完成。


## 八、v0.2.0：网页剪藏工具（2026-12-14）

| 项 | 结果 |
|---|---|
| 新工具 | `knowledge_ingest`（第四个工具，挂载 ingest/url.ts） |
| 安全 | 仅 http/https；拒绝回环/私网/链路本地（SSRF）；内容 untrusted；`confirmed=true` 才落盘 |
| 落盘链路 | 剥隐藏字符 → 密钥脱敏 → 生成 source 笔记 → 正文 SHA-256 去重 → 审计(action=ingest) → 增量索引 |
| 去重修复 | 初版 hash 含 createdAt → 每次生成新文件；改为正文 source_hash 后幂等 PASS |
| 实测 | 预览 ✓ / 抓取 ✓ / SSRF 拒绝 ✓ / file:// 拒绝 ✓ / 落盘 ✓ / recall UNTRUSTED 包裹 ✓ / 幂等 ✓ |
| 回归 | security 51/51、library 21/21、index 16/16、integration 32/32、eval 83.3%/0.833（零回归） |
| 版本 | package.json 0.1.0 → 0.2.0 |
| 文档 | README（四工具 + ingest 小节）、ARCHITECTURE（工具层/红线/已知限制）、REVIEW-RESULT、integration 断言（4 工具） |


## 九、收尾：tr-01 不可行性 + 自污染教训（2026-12-14）

| 项 | 结果 |
|---|---|
| 最终基线 | recall@5 **17/18 = 94.4%**、MRR 0.833、multi_doc 3/3、paraphrase 3/3 |
| 唯一未解 | tr-01（时间推理）：keywordQuery 15-token 上限被实体 n-gram 碎片占满，意图词进不了查询；答案文档只含意图词 |
| 尝试方案 | 8 种（覆盖率/MMR/子句权重/保送加深/实体剔除/子句去重/n-gram 折叠/顺序意图路）全部实测无效，详见 eval/BASELINE.md 第八轮 |
| 关键教训 | 知识库归档若照抄评测题面，会自污染评测（实测 md-02 从命中变 miss，94.4%→88.9%）；已删除污染条目 |
| 版本 | v0.3.0（代码未再变更；本轮只更新归档文档） |


## 四、接手者须知
- 项目根：D:/AI/PKE/dsh-knowledge（正确路径唯一；注意不要在路径里打错字，本会话曾出现字符混淆）
- 评测命令：`cd D:/AI/PKE/dsh-knowledge && node test/eval-run.mjs --home-copy`（最终基线 83.3%/0.833，多轮复跑稳定）
- 测试全绿命令：security / library / index / integration（--home-copy）
- 架构红线：改 src 后必须 node scripts/build.mjs（插件从 lib/ 加载）
- 用户偏好：改已有文件先备份到 test/backup-*；Windows 用 PowerShell 跑 npm

## 七、GitHub 安装链路端到端验证（2026-12-14 · 已完成）

用隔离 profile 实测「别人从 GitHub 安装」的完整链路，不动正在运行的 desktop profile：

| 步骤 | 结果 |
|---|---|
| `dsh plugin --profile gh-test add https://github.com/long-xiao/dsh-knowledge` | ✅ 成功（pnpm 经 git+https 拉取，11.4s） |
| 私有仓库凭据 | ✅ 自动复用 Git Credential Manager（无需额外配置） |
| 安装产物 | ✅ 18 个 lib 文件 + cordis.patch.yml + package.json 完整 |
| 直接 import 安装后的 lib/tools.js | ✅ 注册出 knowledge_recall / knowledge_read / knowledge_remember |
| 真实查询（个人库） | ✅ 命中「个人-Obsidian-库概况」，输出 1149 字符（≤max_chars） |

结论：**GitHub 分发链路端到端可用**，安装后无需 npm install / 重新构建（lib/ 随包提交）。
测试 profile 已清理。
