# dsh-cleanup

[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的本地存储清理插件：体检、备份后删除对话、清理孤儿附件、备份还原、对话上锁。入口在左侧栏「清理」，同时提供 `cleanup_inspect` / `cleanup_apply` 两个工具。

本项目基于 [st0pandg0/dsh-cleanup](https://github.com/st0pandg0/dsh-cleanup)（MIT）改进，保留原许可与署名。当前版本 **0.4.1**。

## 安装

要求：DSH 0.4.x（在 0.4.0-rc.1 上验证），Node ≥ 22.15。插件是源码即产物，无第三方依赖、无安装脚本。

在插件管理的 **添加插件** 中选择本地 0.4.1 包，或解压源码包并指定 `dsh-cleanup/` 文件夹。也可以使用：

```js
plugin_manager({ action: 'install_bundle', target: 'C:\\path\\to\\dsh-cleanup' })
```

安装后左侧栏「插件市场」下方出现「清理」入口即可使用。仓库源码位于 [she0914/she_project 的 dsh-cleanup 目录](https://github.com/she0914/she_project/tree/main/dsh-cleanup)。

## 0.4.1：修复 Windows 永久删除备份失败

「永久删除选中备份」遇到 Windows 瞬时占用（`EPERM`、`EBUSY` 等）时不再一次失败就让整批中止。删除前会尽力清掉备份树里的只读属性（不跟随符号链接），随后对同一目录做指数退避重试，最多 10 次、总等待约 10 秒；不可重试的错误立即失败，重试耗尽后仍明确报错，不会伪报删除成功。

附件对象常带只读属性，Windows 的杀毒、索引等程序也可能短暂持有目录句柄。修复前 `fs.rmSync` 默认不重试，一次瞬时冲突就会报错并保留全部备份；修复后这类瞬时冲突会被自动消化。

## 0.4.0：强制删除选中的对话

在「清理 → 对话」勾选后点 **强制删除选中**。无需等待回复结束，也无需先退出当前会话。选中当前会话会立即中断它，包括正在生成的回复和工具调用。

**注意**：宿主会停止后台任务、移除关联计划。还原只能恢复已保存的记录，不能恢复任务或计划，也不会撤销已执行的外部操作。即使后续备份或删除失败，已停止的任务也不会自动重启。

**执行顺序**：

1. **核对选择**：同时选中需要连带删除的子代理和旁支会话；缺选或已上锁时跳过该组。独立分叉与回退分支不随父会话删除。
2. **停止并释放**：请求宿主停止任务，关闭选中会话的本地写入句柄，等待收尾后备份，再由 DSH 的 `workspaceRegistry.deleteSession` 同步删除历史、工作区、归档与置顶记录。需要 JSONL 存储与足够的备份空间。遇到延迟释放会自动重试。其他进程持续持锁、宿主不兼容或备份失败时保留原记录，不强拆文件锁或改用归档。
3. **侧栏与还原**：删除后通知客户端，面板重新拉取会话列表。还原时重新挂接原工作区并恢复置顶状态。启动时只修复清理备份能证明已移走且磁盘和宿主都不存在的记录，保留备份。

## 启动时清理空文件夹

默认在 DSH 宿主加载插件约 8 秒后检查一次。所有代理空闲、没有运行或正在停止的后台作业、插件没有其他清理操作时，才从最深层开始清理当前用户 `.dsh` 中的空目录；有任务或状态未知时跳过，扫描中变忙也会停止。不会周期性扫描。

仅使用非递归的空目录删除，不删文件，不跟随符号链接或目录联接。跳过会话、备份、配置、存储、技能、运行时、插件自身状态、Git 和依赖目录，保留附件与缓存的基础目录。可配置 `pruneEmptyOnStartup: false` 关闭。自定义测试目录不会触发自动清理。

## 功能

| 功能 | 说明 |
|---|---|
| 体检概览 | 对话数 / 占用、孤儿附件数 / 占用、备份数 / 占用、可回收空间与警告 |
| 清理对话 | 点「强制删除选中」立即停止任务，备份到 `$DSH_HOME/backups/` 后删除，可还原记录 |
| 清理孤儿附件 | 只搬没人引用的附件；`files/` 与同摘要的 `file-objects/` 本体联动，备份可还原 |
| 备份管理 | 列出一键还原；「永久删除选中备份」是唯一不可恢复操作，会立即释放空间 |
| 对话上锁 | 内置保护名单 + 面板运行时上锁两层保护，锁定与受保护对话不会被选中或删除 |
| 一键全选 | 对话、孤儿附件、备份三页都支持全选 / 取消全选；对话页包含最近活跃的对话 |
| 直接操作 | 面板不再要求输入 `yes` 或任何确认词，选中后点击即执行；执行期间禁用按钮防重复提交 |
| Agent 工具 | `cleanup_inspect` 只读体检；`cleanup_apply` 需布尔 `confirm: true` 且调用前须征得用户明确同意 |
| 立即同步 | 删除 / 还原对话后侧栏会话记录立即更新，不再出现点击报 `session/not-found` 的幽灵条目 |

### 直接操作的准确范围

- **对话**：面板可强制删除当前运行中的对话。Agent 工具不能等待自身退出，请从面板操作当前对话。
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
node --test test/cleanup.test.js   # Host 服务/算法：标题、孤儿、备份、还原、删除、通知、锁
node --test test/host.test.js      # 路由与工具：直接操作、api-session/removed、还原、CSRF、Agent confirm 布尔门
node --test test/client.test.js    # Client：注册、全选、词典、工具卡片、refreshHostSessions、清单资源
node --test test/startup.test.js   # 启动空闲检测、目录边界、释放期间身份变化
node --test test/remove.test.js    # 永久删除：只读位清理、瞬时 EPERM/EBUSY 重试、重试耗尽报错
```

默认测试只在测试目录或临时目录操作自己构造的数据。另可在设置了 `DSH_INSTALL_DIR` 的桌面版随附 Node 环境中运行 `test/desktop.cjs`，加载原生会话服务并在临时目录复现占用、强制停止、还原和空闲清理，不需要模型请求。修改插件后需重新装载插件或重启 DSH。

## 目录

```text
dsh-cleanup/
├── index.js            Host 入口：两个工具 + 10 条 HTTP 路由（前缀 /dsh-cleanup/api）
├── client.js           Client 入口：侧栏「清理」页、全选与直接操作、会话列表刷新、工具卡片
├── lib/
│   ├── core.js         标题、孤儿引用、硬链接去重、备份清单等纯算法
│   ├── ops.js          Host 服务：备份、还原、通知，其余清理逻辑
│   ├── remove.js       永久删除：清只读位、瞬时占用指数退避重试
│   ├── session-delete.js  宿主删除、关联会话保护、旧索引修复
│   ├── release.js      单会话运行任务与写入句柄释放
│   ├── startup.js      启动时空闲清理空目录
│   ├── locks.js        运行时锁名单
│   ├── paths.js        DSH_HOME 解析与路径派生
│   ├── scanner.js      worker 调度，失败降级同步
│   └── scan-worker.js  worker 本体（只读）
├── cordis.patch.yml    bundle patch（dsh-cleanup 行）
├── locale/{zh,en}.json 插件清单标题与描述
├── icon.svg            图标
├── docs/DEVELOPMENT.md 实现与维护笔记
├── LICENSE             上游 MIT 许可
└── test/               假数据夹具、回归测试与桌面集成测试
```

## 已知限制

1. 通过 Agent 工具 `cleanup_apply` 还原的会话，侧栏可能需要等下一次列表刷新或重开页面才出现；面板里的「还原」按钮会立即刷新。
2. 上锁是插件级保护，拦不住 DSH 自身的归档或用户直接改文件系统。
3. 附件清理依赖日志中的结构化摘要引用，无法判断语料时会拒绝而不是猜测。
4. 运行态检查与宿主删除不是原子操作，清理期间请勿同时对选中会话启动任务。

## 许可

MIT，保留上游 `st0pandg0/dsh-cleanup` 的版权与许可，详见 [LICENSE](LICENSE)。
