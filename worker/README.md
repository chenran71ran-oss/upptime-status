# 服务状态监控

在仓库根目录使用 Node.js 24 和完整 Git 历史。先生成 Pages 快照，再生成 Worker 配置，避免两端使用不同的服务名单。

```powershell
cd custom-site
npm ci
npm run typecheck
npm run build
cd ../worker
npm ci
npm run typecheck
npm test
npm run check:deploy
npm run preview
```

打开 http://127.0.0.1:4179/ 或 /history/emby。每次启动使用独立的本地 D1，立即请求监控目标，此后每五分钟一轮；关闭预览会停止探测，重启不保留本地检测记录。联调延迟来自运行预览的电脑。只看静态回退时，在 custom-site 运行 `npx vite preview --host 127.0.0.1 --port 4178`。测试使用隔离的故障响应；`check:deploy` 只做 dry run。

## 数据与接口

- `scripts.mjs` 读取 .upptimerc.yml、历史汇总和本次 Pages 快照，生成不入库的 src/targets.json。改变探测目标或状态码时需重建两端。仅接受配置内的 HTTPS 目标，手动处理重定向，访问入口和探测路径分开。
- 每轮按 UTC 五分钟时隙去重，单次请求超时 5 秒。首次失败后等 1.5 秒复查，复查成功记为降级，两次失败打开事件，下一次首测通过关闭事件。响应时间为首测收到响应头的耗时，两个结果均保存在 checks 中。
- 只导入首次采集所在 UTC 日期之前的历史日汇总。24 小时、7 天从新探针开始；30 天、1 年、全部包含旧日汇总。时间桶对齐 UTC，包含当前未结束的时段。可用率按非中断样本占比，漏检单算覆盖率。原始记录保留 30 天，小时汇总保留 90 天，日汇总长期保留。
- `GET /api/status` 读取最近成功生成的快照；`GET /api/services/emby?range=month` 支持 day、week、month、year、all。曲线分别使用原始、小时、日、日、日数据；分位数只对完整的原始记录计算。`GET /api/incidents` 提供近期监控事件及切换时已关闭的历史事件。
- 快照首次生成前返回 503。页面冷启动可回退 Pages；成功读取实时数据后，刷新失败保留已有记录并提示延迟。超过 12 分钟没有新探测的 Worker 数据、超过 30 小时的静态检测数据均标为待更新。

## 上线与回退

得到发布授权后，先核对 Cloudflare 账号、域名和现有路由，创建或确认专用 D1 status-db，应用 migrations/0001_monitor.sql，并核对 DB 绑定。仅将 status.chenran71ran.cc/api/* 指向 status-monitor，页面与 /data/status.json 保持由 Pages 提供。启用五分钟定时任务，至少观察两个不同的时间戳、九个服务的预期状态码、详情和事件，再验证 Pages 生产版本。

建议与 Upptime 并行 48–72 小时，核对漏检、告警差异、Worker CPU、D1 读写及配额。若需回退，撤销本次 API 路由并暂停新定时任务，保留 D1 历史；重新打开页面即可读取 Pages 快照。不要停用静态数据源或历史告警工作流。
