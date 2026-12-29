# 服务状态监控（Status V2.2）

在仓库根目录使用 Node.js 24 与现有 lockfile。本地验证全部离线执行（不运行任何 deploy 子命令、不向外网真实服务发探测）。

```powershell
# 本地离线验证（Node 24）
cd F:\cf-four-pages-1214\up-ci\worker
npm.cmd run prepare:config
.\node_modules\.bin\tsc.cmd --noEmit
node --test test/*.test.mjs

cd ..\custom-site
npm.cmd run typecheck
.\node_modules\.bin\vite.cmd build
node build.mjs --post-build
```

> **重要隔离提示**：`worker/preview.mjs`（`npm run preview`）会立即向线上九项真实目标发起外网探测并每 5 分钟循环一次；`custom-site/build.mjs --data-only` 会请求 GitHub Issues API。**故障注入、负载压测与离线 UI 联调严禁使用 `npm run preview`**，应使用 `local.mjs` 的隔离本地 D1 + 显式 `outboundService`（拒绝未知 URL）及仅绑定 `127.0.0.1` 的本地前端代理。

## 架构与数据契约

### 1. 配置、真实时钟与离线历史种子

- `worker/scripts.mjs` 读取 `.upptimerc.yml`、本地静态快照与 `history/*.yml`：
  - 生成**精简运行配置** `src/targets.json`（不入库，仅含九项探测规则、站点元信息与已关闭历史事件，不打包历史日汇总）。
  - 独立生成**离线历史种子** `seed-history.json`（不入库），直接从完整 `git log` 读取 `history/<slug>.yml` 与 `history/summary.json`。浅克隆仓库时显式输出边界提示，不伪造缺失历史。
- **真实生产时钟（无任何偏移）**：`slot = floor(scheduledTime, 300_000)` 仅用于计划、顺序、去重与归桶；`checkedAt` 为每个服务首次成功或复检实际完成/失败时刻（生产默认 `Date.now()`，仅测试入口支持注入 `Clock`）；`generatedAt` 为实际生成时间。统计权重截止点 `cutoffMs = min(slot + SLOT, max(slot, lastCheckAt))` 与按服务真实完成时间 `slugWatermark` 计算的事件可见性边界严格分离。

### 2. 接口清单与严格双版本兼容

- **V3 轻量按需接口（新前端默认）**：
  - `GET /api/overview?range=day|week|month|year|all`（默认 `month`）：`schemaVersion: 3, view: "overview"`，共享 `axes` + 9 元组 `buckets` + 当期 `metric` + `openIncidents`。默认 30d 未压缩 UTF-8 JSON < 20 KB（远低于 80 KB 上限）。
  - `GET /api/v3/services/:slug?range=day|week|month|year|all`（默认 `day`）：`schemaVersion: 3, view: "service-detail"`，仅含请求周期的 `metric`、`timeline`、`series`、时间加权有界趋势（≤180 点）、`incidents` 与版本头。
  - `GET /api/heartbeats`：`schemaVersion: 3, view: "heartbeats"`，按需返回九项最近 ≤36 条真实检测元组及 `(publishedSlot, revision)`。
  - `GET /api/incidents`：`schemaVersion: 2`，按需返回近期事件（含顶层 `publishedSlot`/`revision`/`generatedAt`）。
- **V2 完整向后兼容接口（旧前端/旧客户端）**：
  - `GET /api/status`：完整 `schemaVersion: 2`（五周期 `metrics`/`timelines` + `heartbeats`），按需构造并走强版本 `ETag` 与版本化 Edge Cache，**Cron 不再每 5 分钟双写 330 KB 大快照**。
  - `GET /api/services/:slug?range=day|week|month|year|all`（默认 `day`）：**真完整 V2 详情**，仅为目标服务构造完整五周期 `metrics`/`timelines` + `heartbeats`（与同版 `/api/status` 逐值对齐，仅请求周期额外附带原始样本 nearest-rank `P75`/`P95`），保留原 `hour`（week）/ `day`（month/year/all）时间分辨率。
  - 所有版本化响应均附带强 `ETag`（包含格式版本、路径、范围、`slot` 与 `revision`）；同槽升 `revision` 时 `ETag` 变化，旧 `If-None-Match` 返回 `200` 而非过期 `304`。
- **零停机迁移桥与零闲置传输（F3）**：`readPublishedHead()` 在单批中仅当 `snapshots(id=1).slot > COALESCE(published_state.slot, -1)` 时才投影旧快照正文；常规 V2.2 读路径（无旧快照、`A < B` 或同槽）下旧快照返回 **0 行 / 0 B**。`0002_v2_2_views.sql` 应用后、首轮 V2.2 Cron 前（以及回滚旧版后再重升至 V2.2 时 `snapshots.slot > published_state.slot`），读取严格锚定 `snapshots(id=1)` 的 `legacySlot` 并实时查询匹配的 D1 `checks`/`rollups`/`incidents`（自动隔离未提交尾槽 B）；若更新的旧快照 `C` 损坏则 fail-closed 返回可重试 `503 no-store`，绝不静默倒退至旧 `B`。
- **离线历史补录原子同槽升版（F2）**：`worker/src/backfill.ts`（本地离线工具，非公网接口、不随 Cron 执行）在存在活动 `published_state(S, R)` 时，先计算差集再以有界原子分段（每段 ≤400 行、单批 `CHECK(id=1)` OCC 守卫）同槽推进 `revision = R + 1`、`history_epoch + 1`、`published_state.meta_json` 与 `published_views['overview:month']`；无新行时不升版、不失效；正常 Cron 与封存提交均校验 `(slot, revision, history_epoch)`，避免旧历史覆盖新补录或产生强 ETag 撞车。

## 统计口径说明（统一时间加权累加器）

`shared/periods.ts` 使用单一可合并中间量 `MetricAccumulator` 贯穿历史日、实时槽、分桶、Tooltip、周期 KPI 与详情 `trend.points`（`buildWeightedTrendFromRollups`）：

- **区间对齐**：所有周期采用 UTC 左闭右开 `[start, end)`，保留当前未结束分区；`day`/`week` 自 `liveStart` 起算，`month`/`year`/`all` 结合导入的历史完整日与实时数据。
- **统一时间权重**：
  - 完整历史日权重 `86,400 s`：有权威 `downMinutes > 0` 时直接扣除停机分钟（不重复扣同日 `down` 样本）；仅有稀疏日样本时按非 `down` 样本占比作日级估计。
  - 实时已结束观测槽权重 `300 s`；当前最新未闭合尾槽权重 `clamp(cutoffMs - slot, 0, 300_000) / 1000` 秒（`0 s` 时分母为 0 返回 `null`）。
- **公式**：
  - `uptimePct = 100 × ΣavailableWeight / ΣavailabilityWeight`（非 `down` 即可用，`degraded` 保留异常状态与证据）
  - `avgMs = Σ(有效响应 × 对应时间权重) / Σ有效响应时间权重`（保留 `0 ms` 合法值，排除 `null` 超时）
  - `coveragePct = 100 × Σobserved / Σplanned`
  - 趋势超过点数上限（V3 `180` 点）时按固定 UTC 日历时间区间合并原始未舍入累加量，不按记录数切块，不压缩缺测区间。
- **新旧口径差异核对**：
  - *同一 UTC 日 22 ms（满 300s 槽）+ 160 ms（尾槽经过 0s / 60s / 300s）*：KPI、时间柱与 `trend.points` 均严格一致为 **`22 / 45 / 91 ms`**。
  - *历史完整日（1 条 `120 ms`、停机 `60 min`）+ 次日实时完整日（288 条 `20 ms`）合并*：`97.92%`、`70 ms`、`degraded`、`289` 样本。
  - *29 个完整正常日 `20 ms` + 今日 1 个已结束 5 分钟 `900 ms` 失败槽*：`99.99%`、`20 ms`（第 1 天在历史日与 288 槽高频日间替换结果不变）。

## 迁移、上线与回滚模板（仅今后获得正式授权后执行）

> 以下命令语法已通过本机锁定的 `.\node_modules\.bin\cf.cmd`（**cf `1.4.0`**）离线 `--help` 核实；**当前未对远端执行任何操作**。所有 `<...>` 均为占位符，执行前必须从实际绑定与当前线上部署核实真实 UUID。

### 1. 前置只读核验（授权后执行）

```powershell
# 核实当前线上 Worker 部署、版本 UUID 及未应用 D1 迁移
# 注：cf 1.4.0 中 d1 migrations 的位置参数为 <D1_DATABASE_UUID>（不是数据库名称），且无 --remote 参数（默认远端，--local 才是本地）
.\node_modules\.bin\cf.cmd workers deployments list --worker status-monitor
.\node_modules\.bin\cf.cmd workers versions list --worker status-monitor
.\node_modules\.bin\cf.cmd d1 migrations list <D1_DATABASE_UUID> --dir ./migrations
```

### 2. 纯加法迁移与 Worker 灰度发布（授权后执行）

```powershell
# 1) 先应用纯加法迁移 0002_v2_2_views.sql（不改 0001 表与触发器，旧 Worker 持续可用）
.\node_modules\.bin\cf.cmd d1 migrations apply <D1_DATABASE_UUID> --dir ./migrations --dry-run
.\node_modules\.bin\cf.cmd d1 migrations apply <D1_DATABASE_UUID> --dir ./migrations

# 2) 构建精简配置并发布新 Worker（观察 >=2 个完整 5 分钟槽、CPU P50/P99 与 D1 读写后再发 Pages）
npm.cmd run prepare:config
.\node_modules\.bin\cf.cmd deploy --no-provision
```

### 3. 回滚前置准备、切流与再升级

因 V2.2 Cron 不再每 5 分钟双写旧 `snapshots(id=1)`，直接切回旧版 Worker（如 `1054fe00`）若不做准备，在旧版下一次 5 分钟 Cron 前可能读到多日前的旧 `snapshots(id=1)`；同时旧版 `/api/status` 曾使用 `Cache-Control: public, max-age=30` Edge Cache。

- **回切前置校验与中止条件**：
  1. 确认目标恢复点 `<VERIFIED_PREVIOUS_VERSION_UUID>`（经 `cf workers versions list --worker status-monitor` 核实；当前已核实旧版恢复点为 `1054fe00-87a2-40c5-b45a-ecedf2ebf6d2`）。
  2. 通过独立运维脚本 `worker/prepare-rollback.mjs`（`npm.cmd run prepare:rollback`）直接调用 `worker/src/rollback.ts` 中的 `prepareRollbackSnapshot`（不暴露任何公网 HTTP 接口，不随 Cron 执行；远端模式底层走项目锁定的 `cf 1.4.0` `cf d1 query <dbId> --body:file`）：
     - 先执行只读预检确认 `(slot, revision)`、9 项 `service_state` 水位及 `snapshots(id=1)` 状态；
     - 再执行一次性条件原子写入（仅当退出码为 `0` 且状态为 `written` 或 `already_synced` 才可继续；退出码 `2` 表示触发 `uncommitted_tail` / `lagging_service` / `snapshot_newer_than_head` / `aborted_ambiguous_snapshot` / `aborted_contention`，必须中止切流）。

```powershell
# 1) 只读预检远端 D1 回滚就绪态
npm.cmd run prepare:rollback -- --remote --check-only

# 2) 执行一次性条件回滚快照同步（退出码 0 才可继续）
npm.cmd run prepare:rollback -- --remote

# 3) 本地持久化目录离线演练（零外网）
npm.cmd run prepare:rollback -- --local --persist-to <LOCAL_D1_PERSIST_DIR> --check-only
npm.cmd run prepare:rollback -- --local --persist-to <LOCAL_D1_PERSIST_DIR>
```

  3. **准备完成与切流不是同一时刻（必须二次复核）**：真正执行 `deployments create` 切流前，必须再次运行 `npm.cmd run prepare:rollback -- --remote --check-only` 复核当前 `published_state(slot, revision)`、全部 9 项 `service_state` 水位与 `syncedForCutover === true`；若在准备完成到切流之间又发生了新的 5 分钟 Cron 发布或历史补录升版（`(S, R)` 变化），必须**中止切流并重做准备**；切流建议避开整 5 分钟触发前 10 秒窗口，切流后旧版 `/api/status` 边缘缓存至多残留 `30 s`（或在 Dashboard 针对 `status.chenran71ran.cc/api/status` 执行单路径缓存清理）。
- **经本机 `cf 1.4.0` `--help` 核实的回滚命令模板**（注：`cf 1.4.0` **无** `cf workers deployments rollback` 子命令，须使用 `deployments create` 将 100% 流量切回已核实旧版本 UUID；或通过 Cloudflare Dashboard → Workers → `status-monitor` → Deployments 人工回滚）：

```powershell
# 先 dry-run 校验参数格式，再移除 --dry-run 执行切流
.\node_modules\.bin\cf.cmd workers deployments create `
  --worker status-monitor `
  --strategy percentage `
  --versions '[{"version_id":"<VERIFIED_PREVIOUS_VERSION_UUID>","percentage":100}]' `
  --dry-run
```

- **回滚后再重升 V2.2**：无需删除 `0002` 表或重灌历史；旧版若已将 `snapshots(id=1)` 推进至 `C > published_state=B`，重升后的 V2.2 `readPublishedHead()` 自动识别更新且完整的 `C` 桥接服务，绝不回退到旧 `B`，并在下一次 V2.2 Cron 推进至 `D`。全程保持 Upptime 双轨与静态快照，不关闭任何工作流。
