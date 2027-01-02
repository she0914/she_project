/**
 * 永久删除重试：只在临时目录上测试，绝不触碰真实数据。
 * 运行：node --test test/remove.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { clearReadOnly, removePathWithRetry } from '../lib/remove.js'

const eperm = () => Object.assign(new Error('EPERM: operation not permitted, rmdir'), { code: 'EPERM' })
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })

test('瞬时 EPERM/EBUSY 会按指数退避重试，释放后删除成功', async () => {
  const delays = []
  const retries = []
  let calls = 0
  const result = await removePathWithRetry(path.join(os.tmpdir(), 'dsh-cleanup-not-real'), {
    rm: () => {
      calls += 1
      if (calls === 1) throw eperm()
      if (calls === 2) throw busy()
    },
    wait: async (ms) => { delays.push(ms) },
    onRetry: (error, attempt, delayMs) => { retries.push([error.code, attempt, delayMs]) },
  })
  assert.equal(result.attempts, 3)
  assert.equal(calls, 3)
  assert.deepEqual(delays, [150, 300])
  assert.deepEqual(retries, [['EPERM', 1, 150], ['EBUSY', 2, 300]])
})

test('重试等待有上限，次数耗尽后抛出最后一次错误', async () => {
  const delays = []
  let calls = 0
  await assert.rejects(
    () => removePathWithRetry(path.join(os.tmpdir(), 'dsh-cleanup-not-real'), {
      attempts: 6,
      rm: () => { calls += 1; throw eperm() },
      wait: async (ms) => { delays.push(ms) },
    }),
    (error) => error.code === 'EPERM',
  )
  assert.equal(calls, 6)
  assert.deepEqual(delays, [150, 300, 600, 1200, 1500])
})

test('不可重试的错误立即失败，不做无谓等待', async () => {
  let calls = 0
  await assert.rejects(
    () => removePathWithRetry(path.join(os.tmpdir(), 'dsh-cleanup-not-real'), {
      rm: () => { calls += 1; throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' }) },
      wait: async () => { throw new Error('不应等待') },
    }),
    (error) => error.code === 'EINVAL',
  )
  assert.equal(calls, 1)
})

test('ENOENT 视为已删除，不再重试', async () => {
  let calls = 0
  const result = await removePathWithRetry(path.join(os.tmpdir(), 'dsh-cleanup-not-real'), {
    rm: () => { calls += 1; throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' }) },
    wait: async () => { throw new Error('不应等待') },
  })
  assert.equal(result.attempts, 1)
  assert.equal(calls, 1)
})

test('真实目录：清掉只读位并彻底删除嵌套的只读附件对象', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleanup-remove-'))
  try {
    const nested = path.join(root, 'attachments', 'objects', 'ab')
    fs.mkdirSync(nested, { recursive: true })
    const readonlyFile = path.join(nested, 'bb'.repeat(32))
    const readonlyDirFile = path.join(root, 'manifest.json')
    fs.writeFileSync(readonlyFile, 'object-bytes')
    fs.writeFileSync(readonlyDirFile, '{}')
    fs.chmodSync(readonlyFile, 0o444)
    fs.chmodSync(readonlyDirFile, 0o444)
    assert.equal(fs.statSync(readonlyFile).mode & 0o222, 0, '前置条件：附件对象应为只读')

    assert.equal(clearReadOnly(root), 2)
    assert.notEqual(fs.statSync(readonlyFile).mode & 0o200, 0, '只读位应被清掉')
    assert.notEqual(fs.statSync(readonlyDirFile).mode & 0o200, 0, '只读位应被清掉')

    const result = await removePathWithRetry(root)
    assert.equal(result.attempts, 1)
    assert.equal(fs.existsSync(root), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
