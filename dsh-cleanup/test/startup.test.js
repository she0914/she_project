import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { idle, onStartup, pruneEmpty } from '../lib/startup.js'
import { releaseSelected } from '../lib/release.js'

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-empty-test-'))
  const root = path.join(tmp, '.dsh')
  const dir = name => { const target = path.join(root, name); fs.mkdirSync(target, { recursive: true }); return target }
  dir('cache/test/child')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return { tmp, root, dir }
}

test('仅自底向上删除空目录，保留隐藏文件、链接、安装目录与会话', async t => {
  const { tmp, root, dir } = fixture(t)
  const keep = ['backups/a', 'sessions/b', 'profiles/c', 'skills/d', 'misc/node_modules/library', 'attachments/v1/tmp'].map(dir)
  const file = path.join(dir('filled'), '.keep')
  fs.writeFileSync(file, '')
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
  assert.equal(await pruneEmpty(root, () => true), 2)
  assert.ok(!fs.existsSync(path.join(root, 'cache', 'test')))
  for (const p of [...keep, file, outside, root, path.join(root,'link')]) assert.ok(fs.existsSync(p))
  assert.equal(await pruneEmpty(tmp, () => true), 0)
})

test('前台任务、会话所属作业、无主作业及状态未知都阻止清理', async t => {
  const { root } = fixture(t)
  const agent = { id: 'primary', status: 'running' }
  const jobs = new Map()
  const ctx = { get: key => key === 'agents' ? { list: () => [agent] } : { list: id => jobs.get(id) || [] } }
  assert.equal(idle(ctx), false)
  agent.status = 'idle'
  jobs.set(agent.id, [{status:'stopping'}])
  assert.equal(idle(ctx), false)
  jobs.clear(); jobs.set(undefined, [{status:'running'}])
  assert.equal(idle(ctx), false)
  assert.equal(idle({}), false)
  jobs.clear(); assert.equal(idle(ctx), true)
  let checks = 0
  assert.equal(await pruneEmpty(root, () => ++checks < 4), 0)
  const off = onStartup(ctx, root, () => false, 1)
  await off()
  assert.ok(fs.existsSync(path.join(root,'cache','test')))
})

test('释放期间身份替换时不关闭新代理', async () => {
  let agent = { id:'demo' }
  const ctx = { get: () => ({get: () => agent}), parallel: async () => { agent = { id:'demo' } } }
  await assert.rejects(releaseSelected(ctx, ['demo']), /重新打开/)
})
