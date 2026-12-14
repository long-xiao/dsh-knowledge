# dsh-knowledge 发布计划 · RELEASE-PLAN

> 本文件是**计划文档，不执行任何发布动作**。
> 撰写：2026-12-14 · 范围：为 dsh-knowledge 正式发布（v0.1.0 基线）规划分发形态、包内容、安装/升级命令、兼容矩阵、风险与检查清单。
> 依据（均已核对原文）：`package.json`、`docs/DEPLOY.md`（2026-12-12 隔离 profile 验证）、`cordis.patch.yml`、`LICENSE`/`NOTICE`、`README.md`、`REVIEW-RESULT.md`（v0.1 审核）、`HANDOFF.md`（截至 2026-12-14）、`configs/prime-memory-lite.patch.yml`。

---

## 1. 分发形态与推荐

### 1.1 三种形态对比

| 形态 | 现状/障碍 | 优点 | 缺点 |
| --- | --- | --- | --- |
| **link / patch** | ✅ **唯一实测通过**（DEPLOY.md §3.2：`dsh plugin --profile verify add link:D:/AI/PKE/dsh-knowledge` 成功；`--patch overlay` 源路径加载亦可绕过 node_modules 限制，§4.1） | 零发布成本；本机即时迭代（改 `lib/` → 重启 profile 生效）；不碰 npm registry；适合自用/单机内部分发 | 绑定本机/共享盘绝对路径；无 semver 版本治理；不能对外分发；升级依赖重新 link 或路径不变 |
| **npm 包** | ⚠️ 两个硬前置：① name 为 `@local/dsh-knowledge`——`@local` 是 npm 保留的本地开发作用域，registry 不接受发布，必须改名；② `private: true` 必须改为 `false`。另：DSH 从 npm registry 安装插件**未实测** | 标准安装通道、版本化、可复现（`dsh plugin add <pkg>@<ver>`）；`files` 字段已就绪；`dsh.bundle.patch` 随包携带 | 发布是不可逆动作（可用 `npm unpublish` 但污染缓存）；改名会联动 `cordis.patch.yml` 与 profile 引用的一致性（见 §5.4） |
| **GitHub release** | ⚠️ **当前目录不是 git 仓库**（无 `.git/`），需先 `git init` + 建远端 + 打 tag 附 tarball；DSH 对 GitHub/URL 安装来源**未实测** | 开放、可审计、可回滚；tarball 可作 npm 之外的备份通道 | 回路最长（仓库/组织/命名未定）；DSH 侧支持未知，需先验证 |

### 1.2 推荐（分阶段）

1. **现状（自用/内部）**：继续用 **link + patch**（DEPLOY.md 实测路径），零改动、零成本。
2. **首次正式发布**：以 **npm 包**为主通道——先完成改名（去掉 `@local` 或换可发布 scope）、`private: false`、同步 `cordis.patch.yml` 的 name、`npm publish --dry-run` 核对包内容，再用隔离 profile 做一次从 npm 安装的实测（补 §4 兼容验证）；GitHub release 附 tarball 作为镜像。
3. **长期公开**：仓库落地后，GitHub release 与 npm 并行（tag 与 npm version 一一对应）。

**推荐理由**：link/patch 是唯一有验证证据的形态，先保证现有链路不断；npm 是分发成本与治理收益最平衡的通道，但前置改名与 registry 实测不可跳过；GitHub 依赖目前不存在的 git 仓库，列为后续而非首发。

---

## 2. 包内容（files 清单）

`package.json` 的 `files` 字段（原文）：`lib`、`src`、`LICENSE`、`NOTICE`、`README.md`、`cordis.patch.yml`。npm 打包时 `package.json`/`README.md`/`LICENSE` 恒包含，`files` 负责显式收窄其余内容。

| 条目 | 在包内的作用 |
| --- | --- |
| `lib/` | **运行时入口**（`main: ./lib/index.js`，DSH 实际加载；Node 原生类型剥离要求 `.js`，见 DEPLOY.md §4.1 修复） |
| `src/` | 类型声明与源码（`exports["."].types` → `./src/index.ts`；TypeScript 消费者可用） |
| `LICENSE` | Apache-2.0（Copyright 2026 dsh2026） |
| `NOTICE` | 修改自 omdsh-dev/dsh-kb-sieve（Apache-2.0）的声明 + 修改清单 + 第三方组件（fflate MIT） |
| `README.md` | 项目说明、三个工具契约、构建步骤（含 `npm run build` → `lib/` 说明） |
| `cordis.patch.yml` | profile bundle 补丁（insert id: dsh-knowledge + extraRoots），被 `dsh.bundle.patch` 引用，**必须在包内** |

可见性/边界：`scripts/`、`configs/`、`docs/`、`test/`、`eval/` 不在 `files` 中，**不会进入 npm 包**（开发期材料，无需分发；如需随包携带发布说明，可后续把 `docs/` 选择性加入）。发布前用 `npm pack --dry-run` 核对实际清单。

---

## 3. 安装 / 升级命令示例

> ⚠️ 版本号/tag 均为**假设**：当前 `package.json` 版本为 `0.1.0`，假设正式发布版本同为 `0.1.0`、npm dist-tag `latest`、Git tag `v0.1.0`。发布前以实际 version 为准。标【已实测】的来自 docs/DEPLOY.md；标【假设】的未在 DSH CLI 上验证，发布前需逐条确认。

### 3.1 安装

**link（当前形态，【已实测】DEPLOY.md §3.2）**

```
dsh plugin --profile verify add link:D:/AI/PKE/dsh-knowledge
```

（隔离验证时先 `DSH_HOME=D:/AI/PKE/.dsh-verify2 dsh verify --from-default-profile web --dump-config` 建 profile；`link:` 走 pnpm 本地 link，不依赖 npm 缓存。`--patch overlay` 源路径加载同为【已实测】可行，DEPLOY.md §4.1。）

**npm 包（【假设】）**

```
# 假设：name 已改为可发布 scope（如 @<scope>/dsh-knowledge）、private: false、registry 可达、
#       DSH 支持 registry 来源（未实测）。semver 写法以 `dsh plugin add --help` 为准。
dsh plugin add @<scope>/dsh-knowledge@0.1.0        # 固定版本
dsh plugin add @<scope>/dsh-knowledge@latest       # dist-tag
```

**GitHub release（【假设】）**

```
# 假设：仓库已建、tag v0.1.0、release 附 tarball，且 DSH 支持 URL/压缩包来源（未实测）。
dsh plugin add https://github.com/<org>/dsh-knowledge/releases/download/v0.1.0/dsh-knowledge-0.1.0.tgz
```

### 3.2 升级

**link 形态**：link 指向同一源码目录，重建产物 + 重启 profile 即生效：

```
cd D:/AI/PKE/dsh-knowledge
git pull            # 假设已入 git 仓库；未入仓库则手动同步
node scripts/build.mjs
# 重启目标 DSH profile（link 模式无独立 update 命令，未实测）
```

**npm 形态（【假设】）**：

```
# 以新版本重复安装覆盖，或使用平台 update 命令（命令名未验证）：
dsh plugin add @<scope>/dsh-knowledge@0.1.1
# 升级后重启 profile 使新 bundle 生效（未实测）
```

---

## 4. 兼容矩阵

| 维度 | 声明（package.json engines） | 验证状态与证据 |
| --- | --- | --- |
| **DSH** | `dsh: ">=0.2.2-rc.5"` | ✅ 已验 **0.2.2-rc.5**（DEPLOY.md：Windows / Node 24.15.0 隔离 profile 安装 + self-check；REVIEW-RESULT.md F1/F2）。更高版本未做回归，DSH API 变更风险见 §5 |
| **Node** | `node: "^22.19.0 || >=24.0.0"` | ✅ 已验 **v24.15.0**（DEPLOY.md 环境）。**Node 22.19+ 未实测**（devDependencies 仅为 `@types/node ^22.20.0`，只覆盖类型层）。运行时依赖 `node:sqlite`（FTS5）与 Node 内置模块 |
| **OS** | 未声明 | ✅ **Windows 已验证**（npm link 符号链接、路径、进程树回收均在 Windows 上验证）。❌ **Linux / macOS 未验证**：`node:sqlite` FTS5 可用性、路径分隔符、符号链接/硬链接行为需实机 smoke test |
| **浏览器侧（工具可用性）** | — | 三个工具经 `ctx.tools.register` 暴露，随 profile 注入 web 会话。✅ 真实 desktop 会话已验证模型可调用 `knowledge_recall`（HANDOFF·一句话现状）；⚠️ 隔离 profile 无模型配置，**F3「模型侧可见性」未自动化复验**（REVIEW-RESULT.md F3 ⬜） |

补充：运行时无原生模块编译（`node:sqlite` FTS5 + `fflate`），理论跨平台，但**必须实测后才能在文档中宣称支持**。

---

## 5. 已知风险与未验证项

1. **OS 兼容未验证**（Linux/macOS）：`node:sqlite` 的 FTS5 支持依赖 Node 构建；路径、符号链接与锁行为（`src/lock.ts`）在不同平台可能不同——发布前至少各跑一次 smoke test。
2. **install 后插件激活**：link 安装链路与激活 ✅（DEPLOY.md + REVIEW-RESULT F2 self-check 200 `{applied:true, tools:[三个]}`）；但这是 **2026-12-12 基线**，新 profile、新 DSH 版本、或包内容变化后需复测。node_modules 下 TS 类型剥离被拒的问题已通过 `main` 指向 `lib/index.js` 解决（DEPLOY.md §4.1 → 已修复），回归风险低但仍属历史坑。
3. **与 prime-memory 共存**：降耗补丁 `configs/prime-memory-lite.patch.yml`（dsh-memory 的 live 配置：关图抽取/技能注入、词法优先、不每步注入）已单独验证（提问→首答中位数 8.9s→6.2s，HANDOFF）；但「两个记忆类插件同时开启、数据面不冲突」的对照共存验证未做（REVIEW-RESULT F4 🟡）。
4. **npm 发布前置（阻塞项）**：`private: true` 需改 `false`；`@local/` scope 为 npm 保留本地作用域**不可发布**，必须改名。改名须联动：`cordis.patch.yml` 的 `name`（DEPLOY §3.3 显示 `--dump-config` 输出的 name 即 `@local/dsh-knowledge`）与 profile bundles 引用——不一致会导致 patch 匹配失败。
5. **无 git 仓库**：`D:/AI/PKE/dsh-knowledge` 当前没有 `.git/`，GitHub release 形态前置需要 `git init` + 建远端（组织/命名未定，需产品决策）。
6. **index 路径假设**：`cordis.patch.yml` 的 `extraRoots: [dsh-knowledge]` 是**相对工作区**的目录名（让插件自文档可被 recall）；其他机器/工作区若目录名不同则静默跳过（设计如此，不影响其余来源，但发布说明需写清楚）。
7. **检索质量限制**：REVIEW-RESULT 记录的问题（弃答信号、多文档综合、索引文件降权）多数已在 2026-12-14 修复并在 HANDOFF 更新（recall@5 77.8%、MRR 0.807）；发布前应基于**最新代码**重跑 security、integration、eval 确认零回归。
8. **依赖与 peer 策略**：唯一运行时依赖 `fflate ^0.8.2`（NOTICE 已声明 MIT）；peerDependencies `@deepseek-ai/dsh-tools ^0.0.1`、`cordis ^4.0.0-rc.7` 须由宿主 DSH 提供——发布时**保留 peer 而非 dependencies**，避免版本冲突；link/overlay 形态下要保证 node_modules 里已有 `fflate`。
9. **Node 22.19 与更高 DSH**：两者均未实测（见 §4），进入兼容矩阵宣传前需补一次实测。

---

## 6. 发布检查清单

### A. 代码与基线（每次改码后回归）

- [ ] `npm run typecheck`（`tsc -b --pretty false`，package.json scripts）通过
- [ ] `npm run build`（`node scripts/build.mjs`）产出 `lib/` 且与 `src/` 同步
- [ ] 测试零回归：`test/security.test.mjs`、`test/integration.mjs`、`test/library`、`eval-run`（以最新基线数为准）

### B. 发布前置（阻塞项，逐条关闭）

- [ ] 清理验证残留：`.dsh-verify*`、`.pnpm-store`、`test/.tmp*`、`.tools/`、`fde*.mjs` 等（REVIEW-RESULT「发布前必须补」）
- [ ] npm 形态：name 去掉 `@local`（换可发布 scope）、`private: false`、version 定稿
- [ ] 改名联动核对：`cordis.patch.yml` 的 `name` 与 `dsh.bundle.patch` 指向一致；`--dump-config` 输出验证
- [ ] `npm pack --dry-run`：包内容 = §2 files 清单（无 scripts/configs/test/eval 泄漏）
- [ ] DSH 从 registry 安装实测（§3.1 npm 命令）——目前【假设】，发布前必须转【已实测】

### C. 兼容矩阵补测

- [ ] 隔离 profile 全链路：link 安装 → `--dump-config` → 启动 → self-check 200 → 真实会话工具可见（补 REVIEW-RESULT F3）
- [ ] Node 22.19.x 实测一次
- [ ] Linux（WSL/Docker 亦可）与 macOS smoke test（§4 OS 行）
- [ ] 与 prime-memory 共存验证（§5.3，两插件同开观察数据面与 token 开销）

### D. 发布执行与收尾

- [ ] 打 tag：`v0.1.0`（若走 GitHub）与 npm dist-tag `latest` 对应
- [ ] GitHub release 附 tarball（镜像通道，若仓库就绪）
- [ ] README 安装/升级命令与实际一致（签名、来源、版本假设替换为真值）；LICENSE/NOTICE 最终核对
- [ ] 升级演练：从已装旧版升到新版，重启后索引不丢、`knowledge_read` 对旧 ref 仍可展开
- [ ] 发布后创建一个全新 profile，按 DEPLOY.md §7 手动复现一遍作为最终验收

---

## 附：本计划未覆盖 / 需产品决策

- npm 包正式名称（`@local` 不可发布，新 scope/包名待定）。
- 是否建立公开 git 仓库与组织（GitHub release 前置）。
- 发布节奏：v0.1.0 为自用基线还是公开基线（REVIEW-RESULT 建议「不建议现在就对外发布」）。

