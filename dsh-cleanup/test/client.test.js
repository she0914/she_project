/**
 * Client 模块的静态结构测试：不装进 DSH，也能抓出"格式写错、槽位注册错、词典缺键"。
 * 渲染本身无法在这里验证（需要宿主 React 与真实页面），这一点会在交付说明里写明。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const CODE = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

function loadModule() {
  let captured = null
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load(def) { captured = def },
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox, { filename: 'client.js' })
  assert.ok(captured, '没有调用 window.__ModuleLoader__.load')
  return captured
}

/** 够用的 React 桩：只要工厂能构造出来、apply 能跑。 */
function reactStub() {
  class Component {
    constructor(props) { this.props = props; this.state = {} }
  }
  return {
    Component,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
}

test('client 工厂：id 正确、只依赖 react、返回 inject/apply', () => {
  const def = loadModule()
  assert.equal(def.id, 'dsh-cleanup')
  assert.equal(typeof def.factory, 'function')

  const required = []
  const mod = def.factory((name) => {
    required.push(name)
    if (name === 'react') return reactStub()
    throw new Error('不允许的模块依赖：' + name)
  })
  assert.deepEqual(required, ['react'])
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual([...mod.inject], ['slots', 'locale'])
})

test('client 注册侧栏「清理」入口与 main 页面，不再占用设置页导航', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())

  const dicts = []
  const registrations = []
  const injected = []
  let disposed = 0
  const ctx = {
    effect(fn) { const off = fn(); return typeof off === 'function' ? off : () => {} },
    locale: {
      register(ns, d) { dicts.push([ns, d]) },
      bind() { return (key) => dicts[0][1].zh[key] || key },
    },
    slots: {
      inject(slot, cb) {
        injected.push(slot)
        cb()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => { disposed++ }
      },
    },
  }
  mod.apply(ctx)

  assert.equal(dicts.length, 1)
  assert.equal(dicts[0][0], 'dsh-cleanup')

  // 侧栏入口：增强版使用独立 id，order 2 紧跟「插件市场」(order 1)。
  const row = registrations.find((r) => r.options.name === 'sidebar.panellist')
  assert.ok(row, '没有注册 sidebar.panellist')
  assert.equal(typeof row.component, 'function')
  assert.equal(row.options.id, 'dsh-cleanup')
  assert.equal(row.options.order, 2)
  assert.equal(row.options.locale, 'dsh-cleanup')
  assert.equal(row.options.label(), '清理')
  const icon = row.component({ size: 16, active: false })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 16)
  assert.equal(icon.props.height, 16)
  assert.equal(icon.props.stroke, 'currentColor')
  assert.equal(icon.props['aria-hidden'], 'true')
  assert.equal(icon.children.length, 2)
  assert.equal(row.component({}).props.width, 16, '未传 size 时图标应当有默认尺寸')

  // 点击入口后由 main 槽按同一个 key 渲染页面；内容仍是原来的 Panel。
  const page = registrations.find((r) => r.options.name === 'main')
  assert.ok(page, '没有注册 main 页面')
  assert.equal(page.options.key, row.options.id)
  assert.equal(page.options.locale, 'dsh-cleanup')
  assert.equal(typeof page.options.inject, 'function')
  assert.equal(page.options.inject().t('nav'), '清理')
  assert.equal(typeof page.options.inject().refreshSessions, 'function', 'main 面板必须拿到宿主会话列表刷新回调')
  assert.equal(typeof page.component, 'function')
  const wrapper = page.component({ close() {} })
  const tree = wrapper.type(wrapper.props)
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'dshc-page')
  assert.equal(tree.props['data-dsh-cleanup-page'], '')
  assert.equal(tree.children[0].type, 'style', '侧栏页面要自带布局样式')
  assert.equal(tree.children[1].type, 'div')
  assert.equal(tree.children[1].props.className, 'dshc-page-inner')

  assert.equal(registrations.some((r) => r.options.name === 'settings.section'), false, '清理入口已移到侧栏，不应继续出现在设置导航')
  assert.equal(registrations.some((r) => r.options.name === 'settings.section.icon'), false)
  assert.equal(registrations.filter((r) => r.options.name === 'tool.call.toolview').length, 2, '工具卡片注册不受影响')
  assert.equal(disposed, 0)
  assert.ok(injected.includes('sidebar.panellist'))
  assert.ok(injected.includes('main'))
  assert.equal(injected.includes('settings.section'), false)
})

test('client 注册两个 tool.call.toolview key（cleanup_inspect / cleanup_apply）', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const registrations = []
  mod.apply({
    effect(fn) { fn() },
    locale: { register() {}, bind() { return (key) => key } },
    slots: {
      inject(_slot, cb) { cb() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  })
  const cards = registrations.filter((r) => r.options.name === 'tool.call.toolview')
  assert.deepEqual(cards.map((r) => r.options.key), ['cleanup_inspect', 'cleanup_apply'])
  for (const card of cards) {
    assert.equal(typeof card.component, 'function')
    const wrapper = card.component({ phase: 'preparing', toolName: card.options.key, block: { name: card.options.key } })
    assert.equal(typeof wrapper.type, 'function', '包装组件应当渲染出卡片组件')
    const el = wrapper.type(wrapper.props)
    assert.equal(el.type, 'div', '卡片应当渲染出一个 div')
    assert.equal(el.props['data-dshc-card'], card.options.key)
  }
})

test('工具卡片模型：健康 / 拒绝 / 失败 / 停止 / 目标数都能读出来', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  let dicts = null
  mod.apply({
    effect(fn) { fn() },
    locale: { register(_ns, d) { dicts = d }, bind() { return (k) => k } },
    slots: { inject(_s, cb) { cb() }, register() { return () => {} } },
  })
  const t = (key) => dicts.zh[key] || key
  const model = mod.internals.cleanupCardModel

  const healthResult = {
    ok: true,
    message: '',
    data: {
      sessionCount: 24, sessionBytes: 20448736,
      attachments: { orphanCount: 4, orphanBytes: 430248 },
      backups: { count: 0, bytes: 0 },
      reclaimableBytes: 430248,
    },
  }
  const okModel = model({
    phase: 'result',
    toolName: 'cleanup_inspect',
    block: {
      kind: 'tool-result',
      call: { name: 'cleanup_inspect', argsRaw: '{"action":"health"}' },
      content: [{ type: 'text', text: JSON.stringify(healthResult, null, 2) }],
      isError: false,
      subCalls: [],
    },
  }, t)
  assert.equal(okModel.state, 'ok')
  assert.equal(okModel.action, 'health')
  assert.equal(okModel.actionLabel, dicts.zh.cardActionHealth)
  assert.ok(okModel.chips.some((c) => c.includes('24')), '健康摘要里应当有对话数')
  assert.ok(okModel.chips.some((c) => c.includes('420.2 KB')), '健康摘要里应当有孤儿占用')
  assert.equal(okModel.resultText.includes('"sessionCount": 24'), true, '原始结果必须还能看到')

  // 破坏性工具：confirm 不是 true 时宿主返回 ok:false → “未执行”
  const refused = model({
    phase: 'result',
    toolName: 'cleanup_apply',
    block: {
      kind: 'tool-result',
      call: { name: 'cleanup_apply', argsRaw: '{"action":"delete_sessions","confirm":false,"ids":["a"]}' },
      content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'NEED_USER_APPROVAL', message: 'confirm 不是 true' }) }],
      isError: false,
      subCalls: [],
    },
  }, t)
  assert.equal(refused.state, 'refused')
  assert.equal(refused.isApply, true)
  assert.equal(refused.message, 'confirm 不是 true')

  const failed = model({
    phase: 'result',
    toolName: 'cleanup_inspect',
    block: { kind: 'tool-result', call: { name: 'cleanup_inspect', argsRaw: '{"action":"health"}' }, content: [], isError: true, error: { name: 'Error', code: 'EACCES' }, subCalls: [] },
  }, t)
  assert.equal(failed.state, 'failed')
  assert.ok(failed.resultText.includes('EACCES'), '失败时要带出错误码')

  const stopped = model({
    phase: 'result',
    toolName: 'cleanup_apply',
    block: { kind: 'tool-result', call: { name: 'cleanup_apply', argsRaw: '' }, content: [], isError: true, error: { code: 'interrupted' }, subCalls: [] },
  }, t)
  assert.equal(stopped.state, 'stopped')

  // 还没结果时：显示目标数，参数原样，结果位置给“还没有结果”
  const preparing = model({
    phase: 'start',
    toolName: 'cleanup_apply',
    block: { name: 'cleanup_apply', argsRaw: '{"action":"delete_sessions","confirm":true,"ids":["a","b"]}' },
  }, t)
  assert.equal(preparing.state, 'running')
  assert.deepEqual([...preparing.chips], ['目标 2 项'])
  assert.equal(preparing.resultText, dicts.zh.cardWaiting)
  assert.equal(model({ phase: 'preparing', toolName: 'cleanup_inspect' }, t).argsText, dicts.zh.cardNoParams)
})

test('工具卡片能构造出来（prepare / start / result 三个阶段）', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const registrations = []
  mod.apply({
    effect(fn) { fn() },
    locale: { register() {}, bind() { return (k) => k } },
    slots: {
      inject(_s, cb) { cb() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  })
  const cases = [
    { phase: 'preparing', block: { name: 'cleanup_inspect' } },
    { phase: 'start', block: { name: 'cleanup_apply', argsRaw: '{"action":"restore_backup","confirm":true,"name":"x"}' } },
    {
      phase: 'result',
      block: {
        kind: 'tool-result',
        call: { name: 'cleanup_inspect', argsRaw: '{"action":"health"}' },
        content: [{ type: 'text', text: JSON.stringify({ ok: true, message: 'ok', data: { sessionCount: 24, sessionBytes: 20448736, attachments: { orphanCount: 4, orphanBytes: 430248 }, backups: { count: 0, bytes: 0 }, reclaimableBytes: 430248 } }) }],
        isError: false,
        subCalls: [],
      },
    },
    {
      phase: 'result',
      block: { kind: 'tool-result', call: { name: 'cleanup_apply', argsRaw: '{"action":"clean_sessions"}' }, content: [], isError: true, error: { name: 'Error', code: 'X' }, subCalls: [] },
    },
  ]
  for (const card of registrations.filter((r) => r.options.name === 'tool.call.toolview')) {
    for (const c of cases) {
      const wrapper = card.component({ toolName: card.options.key, phase: c.phase, block: c.block })
      const el = wrapper.type(Object.assign({}, wrapper.props, { t: (k) => k }))
      assert.equal(el.type, 'div')
      assert.equal(el.props['data-dshc-card'], card.options.key)
      const kinds = el.children.map((child) => (child && typeof child === 'object' ? child.type : null))
      assert.ok(kinds.includes('style'), '卡片要自带样式')
      assert.ok(kinds.includes('details'), '参数与结果要能展开')
    }
  }
})

test('中英词典键集合一致，且覆盖所有界面文案', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  let dicts = null
  mod.apply({
    effect(fn) { fn() },
    locale: { register(_ns, d) { dicts = d }, bind() { return (k) => k } },
    slots: { inject(_s, cb) { cb() }, register() { return () => {} } },
  })
  const zhKeys = Object.keys(dicts.zh).sort()
  const enKeys = Object.keys(dicts.en).sort()
  assert.deepEqual(enKeys, zhKeys, '中英键必须一一对应')
  for (const key of zhKeys) {
    assert.ok(dicts.zh[key] && String(dicts.zh[key]).trim() !== '', '中文缺文案：' + key)
    assert.ok(dicts.en[key] && String(dicts.en[key]).trim() !== '', '英文缺文案：' + key)
  }
  // 关键文案必须在
  for (const key of ['nav', 'title', 'deleteSelected', 'selectAll', 'deselectAll', 'selectAllSessionsHint', 'orphanSelectHint', 'backupSelectHint']) {
    assert.ok(dicts.zh[key], '缺少关键键：' + key)
  }
  assert.match(dicts.zh.orphanSelectHint, /全选/)
  assert.match(dicts.zh.backupSelectHint, /全选/)
  assert.match(dicts.en.orphanSelectHint, /Select all/)
  assert.match(dicts.en.backupSelectHint, /Select all/)
  // 旧的输入确认流程文案全部删除；界面上不再出现要求输入 yes 的提示
  for (const prefix of ['confirm', 'cancel']) {
    assert.equal(zhKeys.some((key) => key.toLowerCase().startsWith(prefix)), false, '残留旧弹窗文案键：' + prefix)
  }
  for (const value of [...Object.values(dicts.zh), ...Object.values(dicts.en)]) {
    assert.equal(/\byes\b|输入.{0,8}确认|type yes/i.test(String(value)), false, '仍存在要求输入确认词的界面文案：' + value)
  }
})

test('client 源码没有引入宿主内部包、没有操作 document.body、没有本地存储', () => {
  assert.equal(/require\(['"]@deepseek-ai\//.test(CODE), false)
  assert.equal(/document\.body/.test(CODE), false)
  assert.equal(/localStorage|sessionStorage/.test(CODE), false)
  // 只用 --dsw-alias-* 主题变量，不写死颜色（rgba 只用于遮罩）
  const colorLiterals = CODE.match(/#[0-9a-fA-F]{3,8}\b/g) || []
  assert.deepEqual(colorLiterals, [], '不应出现写死的十六进制颜色')
})

test('上锁 / 解锁：词典齐全，点击按钮直接调用 /set-lock，不再走输入确认', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  let dicts = null
  mod.apply({
    effect(fn) { fn() },
    locale: { register(_ns, d) { dicts = d }, bind() { return (k) => k } },
    slots: { inject(_s, cb) { cb() }, register() { return () => {} } },
  })
  for (const key of [
    'colLock', 'lockAction', 'unlockAction', 'badgeBaseline', 'badgeLocked',
  ]) {
    assert.ok(dicts.zh[key], '中文缺锁相关文案：' + key)
    assert.ok(dicts.en[key], '英文缺锁相关文案：' + key)
  }
  assert.equal(Object.keys(dicts.zh).some((key) => /^confirm(Lock|Unlock)/.test(key)), false)
  // 两个方向都直接发到同一个 /set-lock；请求体只有 id 与 locked，没有确认字段
  assert.match(CODE, /postJson\('\/set-lock', \{ id: session\.id, locked \}\)/)
  assert.match(CODE, /const kind = locked \? 'lock-session' : 'unlock-session'/)
  assert.match(CODE, /onClick: \(\) => changeLockNow\(s, !s\.locked\)/)
  // 内置保护的对话在行里不给上锁/解锁按钮（只显示"永不删除"）
  assert.match(CODE, /s\.protected\s*\?\s*h\('span'/)
})

test('对话全选：一键选中所有可删除对话（包括最近活跃），排除内置保护与已上锁，并可取消', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const { selectableSessionIds, toggleAllSessionSelection } = mod.internals
  const items = [
    { id: 'session-a', title: '普通对话', recent: true },
    { id: 'session-b', title: '刚刚还在写入的对话', newest: true, recent: true },
    { id: 'session-protected', title: '内置保护', protected: true },
    { id: 'session-locked', title: '用户上锁', locked: true },
  ]
  assert.deepEqual([...selectableSessionIds(items)], ['session-a', 'session-b'])
  assert.deepEqual([...selectableSessionIds(null)], [])
  assert.deepEqual([...toggleAllSessionSelection([], items)], ['session-a', 'session-b'], '全选不包含受保护或上锁项')
  assert.deepEqual([...toggleAllSessionSelection(['session-a'], items)], ['session-a', 'session-b'], '部分选中后一键补全，不产生重复')
  assert.deepEqual([...toggleAllSessionSelection(['session-b', 'session-a'], items)], [], '已全选时再点击就取消全选')
  assert.deepEqual([...toggleAllSessionSelection([], [{ id: 'only', protected: true }, { id: 'locked', locked: true }])], [], '没有可删除项时不会误选')
  assert.deepEqual([...toggleAllSessionSelection(['stale-id'], items)], ['session-a', 'session-b'], '旧的无效勾选会被清理')
})

test('孤儿附件全选：只选可清理项，跳过最近改动与无效路径，支持补全和取消', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const { selectableOrphanPaths, toggleAllSelection } = mod.internals
  const items = [
    { relPath: 'objects/aa/old-object', bytes: 1024, fresh: false },
    { relPath: 'request-images/bb/old-cache', bytes: 512 },
    { relPath: 'files/cc/digest/manual.pdf', linked: true },
    { relPath: 'file-objects/cc/digest', bytes: 4096 },
    { relPath: 'objects/dd/recent-object', fresh: true },
    { relPath: 'file-objects/ee/recent-body', fresh: true },
    { relPath: '' },
    null,
  ]
  const eligible = selectableOrphanPaths(items)
  assert.deepEqual([...eligible], [
    'objects/aa/old-object', 'request-images/bb/old-cache',
    'files/cc/digest/manual.pdf', 'file-objects/cc/digest',
  ], '全选包含 objects / request-images / files / file-objects 的可清理项')
  assert.deepEqual([...selectableOrphanPaths(null)], [])
  assert.deepEqual([...selectableOrphanPaths([{ relPath: 'objects/new', fresh: true }])], [], '只有新鲜附件时没有可全选项')
  assert.deepEqual([...toggleAllSelection([], eligible)], [...eligible], '一键全选可清理项')
  assert.deepEqual([...toggleAllSelection(['objects/aa/old-object'], eligible)], [...eligible], '部分选中后一键补全，不产生重复')
  assert.deepEqual([...toggleAllSelection(eligible, eligible)], [], '已全选时再点就取消全选')
  assert.deepEqual([...toggleAllSelection(['stale-path'], eligible)], [...eligible], '旧的无效勾选会被清理')
})

test('备份全选：选中当前所有备份（不区分是否可还原或类型），支持补全和取消', () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const { selectableBackupNames, toggleAllSelection } = mod.internals
  const items = [
    { name: 'session-cleanup-2026-01-01T00-00-00', kind: 'sessions', restorable: true },
    { name: 'orphan-attachments-2026-01-02T00-00-00', kind: 'attachments', restorable: false },
    { name: 'other-backup', kind: 'other', restorable: false },
    { name: '' },
    null,
  ]
  const names = selectableBackupNames(items)
  assert.deepEqual([...names], [
    'session-cleanup-2026-01-01T00-00-00',
    'orphan-attachments-2026-01-02T00-00-00',
    'other-backup',
  ], '全选包含当前列出的备份，类型与可还原标记不影响勾选')
  assert.deepEqual([...selectableBackupNames(null)], [])
  assert.deepEqual([...toggleAllSelection([], names)], [...names])
  assert.deepEqual([...toggleAllSelection(['other-backup'], names)], [...names], '部分选中后一键补全，不产生重复')
  assert.deepEqual([...toggleAllSelection(names, names)], [], '已全选时再点就取消全选')
  assert.deepEqual([...toggleAllSelection(['removed-backup'], names)], [...names], '旧的无效勾选会被清理')
})

test('面板源码：三个列表共用全选按钮，无输入确认弹窗，所有操作直接发送请求', () => {
  assert.doesNotMatch(CODE, /ConfirmDialog|confirmInputLabel|confirmPlaceholder|dshc-confirm-input|setIntent\(|runIntent/)
  assert.doesNotMatch(CODE, /\bconfirm\s*:/, '客户端发送的请求体不再包含 confirm')
  assert.doesNotMatch(CODE, /s\.recent|badgeRecent/, '界面不再读取或展示最近活跃的删除限制')
  assert.match(CODE, /const rel = 'dsh-cleanup\/api\/' \+ String\(p\)/, '客户端 API 前缀必须与 Host 路由一致')
  assert.match(CODE, /postJson\('\/delete-sessions', \{ ids \}\)/)
  assert.match(CODE, /postJson\('\/clean-orphans', \{ paths \}\)/)
  assert.match(CODE, /postJson\('\/restore-backup', \{ name \}\)/)
  assert.match(CODE, /postJson\('\/delete-backups', \{ names \}\)/)
  assert.equal((CODE.match(/onClick: toggleAllCurrent/g) || []).length, 3, '对话、孤儿附件、备份各一个全选按钮')
  assert.equal((CODE.match(/allCurrentSelected \? t\('deselectAll'\) : t\('selectAll'\)/g) || []).length, 3)
  assert.equal((CODE.match(/disabled: !eligibleItems\.length \|\| !!pending/g) || []).length, 3)
  assert.match(CODE, /selectableOrphanPaths\(orphans \? orphans\.items : \[\]\)/)
  assert.match(CODE, /selectableBackupNames\(backups \? backups\.items : \[\]\)/)
  assert.match(CODE, /\[tab\]: toggleAllSelection\(prev\[tab\], eligibleItems\)/)
  assert.match(CODE, /disabled: !sel\.length \|\| !!pending/)
  assert.match(CODE, /if \(pendingRef\.current\) return/, '执行期间防止重复点击')
  assert.match(CODE, /await loadTab\(isLockOp \? 'sessions' : tabRef\.current\)/, '刷新用户当前所在页，避免切页后看到旧数据')
  assert.match(CODE, /if \(r && r\.ok && \(kind === 'delete-sessions' \|\| kind === 'restore-backup'\)\)[\s\S]*?await refreshSessions\(\)/, '删除与还原会话成功后必须刷新宿主会话列表，侧栏才会立即同步')
  assert.match(CODE, /sessions = ctx && typeof ctx\.get === 'function' \? ctx\.get\('sessions'\) : undefined/, '刷新走宿主 Client 的 ctx.sessions 服务')
  assert.match(CODE, /await sessions\.refresh\(\)/, '必须调用宿主公开的 sessions.refresh()')
  assert.match(CODE, /\} finally \{\s+pendingRef\.current = false\s+setIfAlive\(\(\) => setPending\(''\)\)/, '防重入保持到列表刷新结束')
})

test('refreshHostSessions：调用 ctx.sessions.refresh()，失败或服务缺失时安全降级', async () => {
  const def = loadModule()
  const mod = def.factory(() => reactStub())
  const refresh = mod.internals.refreshHostSessions
  assert.equal(typeof refresh, 'function')

  let calls = 0
  const viaGet = { get(name) { return name === 'sessions' ? { refresh: async () => { calls++ } } : undefined } }
  assert.equal(await refresh(viaGet), true)
  assert.equal(calls, 1)

  const viaProperty = { get() { return undefined }, sessions: { refresh: async () => { calls++ } } }
  assert.equal(await refresh(viaProperty), true)
  assert.equal(calls, 2)

  const missing = { get() { return undefined } }
  assert.equal(await refresh(missing), false, '取不到 sessions 服务时返回 false，不抛错')
  const broken = { get() { return { refresh: async () => { throw new Error('transport down') } } } }
  assert.equal(await refresh(broken), false, '刷新失败时返回 false，不能破坏面板操作结果')
  assert.equal(await refresh(null), false)
})

test('package.json / locale / icon 符合宿主清单要求', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-cleanup')
  assert.equal(pkg.version, '0.4.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.ok(pkg.exports['./locale/*.json'])
  for (const f of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), '缺少文件 ' + f)
  }
  const icon = fs.statSync(path.join(ROOT, 'icon.svg'))
  assert.ok(icon.size < 256 * 1024, '图标超过 256 KiB')

  for (const lang of ['zh', 'en']) {
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', lang + '.json'), 'utf8'))
    assert.ok(meta.meta.title && meta.meta.description, lang + '.json 缺 meta')
  }

  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: dsh-cleanup/)
  assert.match(patch, /name: dsh-cleanup/)
  assert.match(patch, /- id: dsh-cleanup/)
  assert.doesNotMatch(patch, /^\s*recentSessionMinutes\s*:/m, '不再下发五分钟限制配置')
})
