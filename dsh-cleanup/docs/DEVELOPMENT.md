# 开发笔记

面向维护者，说明 **dsh-cleanup 0.4.1** 的实现。安装使用见 [README](../README.md)；上游原始设计背景见包内 `DESIGN.md`（历史参考，与当前实现冲突处以本笔记和 README 为准）。

## 1. 身份与兼容性

```text
package.json  name: dsh-cleanup   version: 0.4.1
index.js      export const name = 'dsh-cleanup'
HTTP 前缀     /dsh-cleanup/api/*
client.js     window.__ModuleLoader__.load({ id: 'dsh-cleanup', ... })
侧栏 / main   id === key === 'dsh-cleanup'，locale 命名空间 'dsh-cleanup'
工具 wire 名   cleanup_inspect / cleanup_apply（未改）
数据目录       $DSH_HOME/backups、$DSH_HOME/dsh-cleanup/locks.json（未改）
```

0.2.0 曾使用本地包名 `@local/dsh-cleanup-plus`、侧栏 id `dsh-cleanup-plus` 与路由 `/dsh-cleanup-plus/api/*`；0.3.0 统一为公开发行名 `dsh-cleanup`。数据目录与备份命名完全兼容，无需迁移；旧版插件应先卸载再安装新版，避免两行同时启用相同的工具名。

## 2. 代码结构

```text
index.js            Host 入口：工具 + 路由 + 宿主事件通知
lib/ops.js          服务唯一实现（面板、Agent 工具共用）
lib/remove.js       永久删除备份：清只读位 + 瞬时占用指数退避重试
lib/core.js         纯算法（标题、孤儿、硬链接、备份清单）
lib/locks.js        运行时锁名单
lib/paths.js        DSH_HOME 与路径
lib/scanner.js      worker 调度，失败降级同步
lib/scan-worker.js  只读扫描 worker
client.js           Client 入口：清理页、工具卡片、会话列表刷新
```

Client 模块只能 `require('react')`，不 import `@deepseek-ai/*`；Host 模块同样不 import 宿主包。颜色只用宿主主题变量。

## 3. 删除链路（0.4.1）

`lib/ops.js` 的 `deleteSessions(ids)` 统一处理保护名单和备份清单，`lib/session-delete.js` 按组调用宿主：

1. 从 `sessionPersistence.list()` 和 `sessions.list()` 获取会话头，只沿 `subagent`、`side` 关系收集后代。所有成员必须已选、未锁且存储位置与备份来源一致。`lib/release.js` 发送 `workspace/session-stop`，再核对剩余 Agent 实例。0.4.0-rc.1 的 Web 控制器未公开 AgentHandle，因此兼容层匹配其父 Fiber 上唯一的 `agentLoop.scope(id)` 组合清理函数。它执行宿主原有的取消、排空、关闭、注销流程，不销毁共享 Fiber。该实现依赖 Cordis 内部元数据，升级后需复测；不能匹配时仅使用标准停止、等待和刷新，不强拆进程锁。
2. 先复制完整记录（排除进程锁），再由 `workspaceRegistry.deleteSession` 删除整组及索引。失败不退回归档，部分失败时仅对确认已移除的成员通知前端。检查与删除不是一个原子事务。
3. 挂载时根据已完成的备份清单核对旧索引，排除磁盘存在、在线、仍可从持久层读到及受保护的会话，再通过工作区接口解除失效关联、置顶和归档。不会删除任何备份。

`onSessionsRemoved(id)` 只在 `result.ok` 且 `moved` 非空后逐项调用；回调异常被捕获并告警，不会把已经完成的删除报告为失败。`index.js` 传入的回调发出宿主标准事件：

```js
ctx.emit('api-session/removed', id)
```

这与 `dsh-api-session-controller` 在 `session/disposed` 时发出的是同一事件，Client 的会话 store 会立即删除该摘要。由于事件在目录搬走之后才发，不会出现「前端已删掉、文件还在」的情况。

### 为什么还需要 Client 刷新

`client.js` 的 `refreshHostSessions(ctx)` 通过 `ctx.get('sessions')`（退回 `ctx.sessions`）调用公开的 `sessions.refresh()`：

- 删除：Host 推送 `api-session/removed` 是主路径；刷新是推送丢失、页面刚重连或宿主列表仍持有 live 会话时的兜底。
- 还原：`restoreBackup` 把目录搬回，按原工作区 `attachSession`，取消归档并按需恢复置顶；Client 刷新后重新从 Host 取回摘要。

`Panel.runAction` 在请求成功且 `kind` 为 `delete-sessions` 或 `restore-backup` 时先 `await refreshSessions()`，再刷新体检与当前标签页。刷新失败只告警，不覆盖操作结果。`refreshHostSessions` 被导出到 `internals` 供测试。

### 仍然存在的边界

- 宿主缺少原生删除接口时拒绝删除，不通过修改索引文件绕过宿主。
- Agent 工具 `cleanup_apply` 的 `restore_backup` 没有对应面板的 Client 刷新；删除则会通过 Host 推送即时更新。
- 已移动到备份的会话，其 projcache / 搜索派生数据库可能保留旧缓存文件，宿主忽略缺失的会话目录，不影响侧栏正确性。

## 4. 其余行为

- 面板请求体仅业务字段：`POST /dsh-cleanup/api/delete-sessions { ids }`、`clean-orphans { paths }`、`restore-backup { name }`、`delete-backups { names }`、`set-lock { id, locked }`。
- 写请求门禁 `guardWrite`：`x-dsh-cleanup: 1`、`application/json`、拒绝 `Sec-Fetch-Site: cross-site`。
- 全选纯函数：`selectableSessionIds`（排除 protected / locked，不看时间）、`selectableOrphanPaths`（排除 fresh）、`selectableBackupNames`（全部备份）、`toggleAllSelection`。
- 上锁 / 解锁、孤儿清理、永久删除备份均直接执行，不要求确认词。
- 永久删除备份先尽力清掉目录树中的只读位（仅 Windows，不跟随符号链接），再对 `EPERM`、`EBUSY`、`EACCES`、`ENOTEMPTY` 等可恢复冲突做指数退避重试：最多 10 次尝试，单次等待上限 1.5 秒，总等待约 9.75 秒。不可重试错误立即失败；次数耗尽后抛出最后一次错误，不伪报成功；`ENOENT` 视为已删除。`force: true` 只忽略不存在，不会重试，因此不能省略这一层。
- `cleanup_apply` 的 `confirm !== true` 仍返回 `NEED_USER_APPROVAL`。
- 运行中的会话不再跳过。保留最近 30 分钟孤儿附件保护和对话锁。跨进程占用在短暂重试后仍存在时明确报错。
- 启动清理由 `lib/startup.js` 的一次性计时器触发。`jobs.list()` 不含有主作业，因此同时调用 `jobs.list(agent.id)` 核对各会话。停用插件会取消计时器和进行中的遍历。仅删除经核对的空目录。

## 5. 开发循环

```bash
node --test test/cleanup.test.js
node --test test/host.test.js
node --test test/client.test.js
node --test test/startup.test.js
node --test test/remove.test.js
```

- 测试只在包内 `_test/` 假 `DSH_HOME` 上运行。
- 修改 `client.js`：刷新页面或等待 Client HMR；修改 Host：在插件管理里重新启用 / 重装或重启 DSH。
- 安装后只读探针：`GET /dsh-cleanup/api/meta` 应返回 `version: "0.4.1"`、`freshMinutes: 30`，且没有 `recentSessionMinutes`。

## 6. 发布流程

1. 更新 `package.json` 版本与 `index.js` 的 `VERSION`，跑完三组测试。
2. 在插件目录外生成 npm tarball：`npm pack --pack-destination <dist>`，得到 `dsh-cleanup-<version>.tgz`。
3. 生成源码 zip：压缩包顶层目录为 `dsh-cleanup/`，不含 `_test/`、`node_modules/`、`.git/`。
4. 将源码提交到 `she0914/she_project` 的 `dsh-cleanup/` 目录（默认分支 `main`）。
5. 建立与版本对应的独立 tag / release，上传 tarball 与 zip，核对资产后再移除过期的清理插件发行版，不修改其他项目。
