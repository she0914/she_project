# dsh-cleanup

[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的本地存储清理插件：体检、归档式清理对话与孤儿附件、备份还原、对话上锁，全部收在左侧栏的「清理」页面里，同时向 Agent 提供 `cleanup_inspect` / `cleanup_apply` 两个工具。

本项目基于 [st0pandg0/dsh-cleanup](https://github.com/st0pandg0/dsh-cleanup)（MIT）改进，保留原许可与署名。当前版本 **0.3.0**。

## 安装

要求：DSH 0.4.x（在 0.4.0-rc.1 上验证），Node ≥ 22.15。插件是源码即产物，无第三方依赖、无安装脚本。

### 方式一：在 DSH 里用发行版 tarball 安装（推荐）

在 DSH 的插件管理中选择 **Add plugin / 添加插件**，填入下面这个地址（或 `plugin_manager` 的 `install_bundle`）：

```text
https://github.com/she0914/she_project/releases/download/dsh-cleanup-v0.3.0/dsh-cleanup-0.3.0.tgz
```

卸载后重新安装同一地址即可恢复，不需要本地源码目录。

### 方式二：下载 zip，解压后从本地目录安装

到 [dsh-cleanup 发行版](https://github.com/she0914/she_project/releases/tag/dsh-cleanup-v0.3.0) 下载 `dsh-cleanup-0.3.0.zip`，解压得到 `dsh-cleanup/` 文件夹，然后在 DSH 的插件管理里选择 **Add plugin** 指向该文件夹，或：

```js
plugin_manager({ action: 'install_bundle', target: 'C:\\path\\to\\dsh-cleanup' })
```

安装后左侧栏「插件市场」下方出现「清理」入口即可使用。仓库源码位于 [she0914/she_project 的 dsh-cleanup 目录](https://github.com/she0914/she_project/tree/main/dsh-cleanup)。

## 0.3.0 修复：清理后侧栏残留失效会话

**现象**：删除对话后，左侧会话记录仍然显示该对话；再点它，右侧报「历史加载失败：session "…" not found（session/not-found）」。

**原因**：插件删对话的做法是把会话目录移进备份，并让宿主把它加入归档集合；但前端会话列表保存的是另一份内存摘要。目录被移走后，前端没有收到失效通知，摘要仍留在侧栏，点击时宿主已经找不到会话文件。

**修复**：

1. **先归档、再搬目录**：批量删除时先把所有待删会话写入宿主归档集合，全部成功后才开始搬目录；搬失败的会话只回滚本次新增的归档，不会出现「归档了一半、目录已经没了」的中间状态。
2. **Host 主动推送移除事件**：会话真正移入备份后，Host 立即对每个被搬走的 id 发出宿主标准的 `api-session/removed` 事件。前端会话 store 收到后直接删除摘要，Agent 工具调用 `cleanup_apply` 删除时也同样生效。
3. **Client 再刷新一次权威列表**：面板删除或还原成功后调用宿主公开的 `ctx.sessions.refresh()`，兜底覆盖推送丢失和还原后重新取回摘要；还原备份后侧栏也会立即恢复该会话，不必重启。

回归测试覆盖：先归档后搬迁的顺序、归档失败不通知前端、通知回调抛错不影响已完成的删除、删除/还原后调用刷新，以及刷新失败时的安全降级。

## 功能

| 功能 | 说明 |
|---|---|
| 体检概览 | 对话数 / 占用、孤儿附件数 / 占用、备份数 / 占用、可回收空间与警告 |
| 清理对话 | 选中或全选后点「删除选中」立即归档并移入 `$DSH_HOME/backups/`，可还原 |
| 清理孤儿附件 | 只搬没人引用的附件；`files/` 与同摘要的 `file-objects/` 本体联动，备份可还原 |
| 备份管理 | 列出一键还原；「永久删除选中备份」是唯一不可恢复操作，会立即释放空间 |
| 对话上锁 | 内置保护名单 + 面板运行时上锁两层保护，锁定与受保护对话不会被选中或删除 |
| 一键全选 | 对话、孤儿附件、备份三页都支持全选 / 取消全选；对话页包含最近活跃的对话 |
| 直接操作 | 面板不再要求输入 `yes` 或任何确认词，选中后点击即执行；执行期间禁用按钮防重复提交 |
| Agent 工具 | `cleanup_inspect` 只读体检；`cleanup_apply` 需布尔 `confirm: true` 且调用前须征得用户明确同意 |
| 立即同步 | 删除 / 还原对话后侧栏会话记录立即更新，不再出现点击报 `session/not-found` 的幽灵条目 |

### 直接操作的准确范围

- **对话**：立即归档并移到备份，仍可还原。正在执行任务的会话会被宿主 `archiveSession` 拒绝（`ACTIVE`），不会搬目录。
- **孤儿附件**：立即移到备份；最近 30 分钟内改动过的（`fresh`）仍受保护，`tmp/` 永不参与。
- **备份**：还原或永久删除都立即执行；永久删除不可恢复，界面已明确标注。
- **上锁 / 解锁**：点击即写入或移出 `$DSH_HOME/dsh-cleanup/locks.json`。

### Agent 工具的同意方式

面板不需要确认词；`cleanup_apply` 仍保留布尔参数 `confirm: true` 的硬门和「先征得用户明确同意」的工具约定，不提供 `delete_backups` 和上锁 / 解锁。

## 配置

`cordis.patch.yml` 默认值：

```yaml
- insert:
    - id: dsh-cleanup
      name: dsh-cleanup
      config:
        protectedSessionIds: []   # 永不删除的内置名单，面板不能解除
        freshMinutes: 30          # 最近 N 分钟改动过的孤儿附件暂不清理
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `protectedSessionIds` | `[]` | 内置保护名单，永不选中、永不删除；不要把个人会话 id 提交到公开仓库 |
| `freshMinutes` | `30` | 孤儿附件新鲜度保护，与已移除的对话最近活跃限制无关 |
| `dshHome` | `$DSH_HOME` → `~/.dsh` | 仅测试或特殊目录使用 |

要覆盖配置，请在 profile 的 `cordis.patch.yml` 用 `- id: dsh-cleanup`；Loader 的 `config` 是整体替换，其余字段要一并写全。旧字段 `recentSessionMinutes` 会被忽略。

## 数据与安全边界

```text
$DSH_HOME/
├── backups/                     删除对话 / 孤儿附件的可还原备份；永久删除备份才真正销毁
│   ├── session-cleanup-<ts>/    sessions/ + manifest.json + workspace.json.bak
│   └── orphan-attachments-<ts>/ attachments/ + manifest.txt + manifest.json
└── dsh-cleanup/
    └── locks.json               手动上锁名单
```

- 面板“删除”对话和附件本质是先移到备份，不是直接销毁；只有永久删除备份不可逆。
- HTTP 写请求必须带 `x-dsh-cleanup: 1` 与 `application/json`，明确跨站请求被拒绝；方法不匹配返回 405。
- 路径逃逸、非法备份名、忙时重复清理、无法判断孤儿语料等原有拒绝逻辑都保留。
- 受保护 / 已上锁会话在单个删除、Agent 工具、批量全选三个入口都被拦住。
- 插件不会读取或上传任何会话内容到网络。

## 路由与接口

- HTTP 路由前缀：`/dsh-cleanup/api`（`meta / health / sessions / orphans / backups / delete-sessions / clean-orphans / restore-backup / delete-backups / set-lock`）。
- Agent 工具：`cleanup_inspect`、`cleanup_apply`。
- 侧栏入口 / main 面板 / locale 命名空间：`dsh-cleanup`。

## 开发与测试

```bash
node --test test/cleanup.test.js   # Host 服务/算法：标题、孤儿、备份、还原、归档顺序、通知回调、锁
node --test test/host.test.js      # 路由与工具：直接操作、api-session/removed、还原、CSRF、Agent confirm 布尔门
node --test test/client.test.js    # Client：注册、全选、词典、工具卡片、refreshHostSessions、清单资源
```

测试只在包内 `_test/` 的假 `DSH_HOME` 上操作自己构造的数据，不碰真实对话或附件。修改 `client.js` 后刷新页面或等 HMR；修改 `index.js` / `lib/*` 后需让宿主重新装载插件或重启 DSH。

## 目录

```text
dsh-cleanup/
├── index.js            Host 入口：两个工具 + 10 条 HTTP 路由（前缀 /dsh-cleanup/api）
├── client.js           Client 入口：侧栏「清理」页、全选与直接操作、会话列表刷新、工具卡片
├── lib/
│   ├── core.js         标题、孤儿引用、硬链接去重、备份清单等纯算法
│   ├── ops.js          Host 服务：归档 → 搬迁 → 通知，其余清理逻辑
│   ├── locks.js        运行时锁名单
│   ├── paths.js        DSH_HOME 解析与路径派生
│   ├── scanner.js      worker 调度，失败降级同步
│   └── scan-worker.js  worker 本体（只读）
├── cordis.patch.yml    bundle patch（dsh-cleanup 行）
├── locale/{zh,en}.json 插件清单标题与描述
├── icon.svg            图标
├── docs/DEVELOPMENT.md 实现与维护笔记
├── LICENSE             上游 MIT 许可
└── test/               假数据夹具与三组回归测试
```

## 已知限制

1. 通过 Agent 工具 `cleanup_apply` 还原的会话，侧栏可能需要等下一次列表刷新或重开页面才出现；面板里的「还原」按钮会立即刷新。
2. 上锁是插件级保护，拦不住 DSH 自身的归档或用户直接改文件系统。
3. 附件清理依赖日志中的结构化摘要引用，无法判断语料时会拒绝而不是猜测。
4. 正在执行任务的会话会被宿主归档接口拒绝；这是运行态保护，不是已移除的时间限制。

## 许可

MIT，保留上游 `st0pandg0/dsh-cleanup` 的版权与许可，详见 [LICENSE](LICENSE)。
