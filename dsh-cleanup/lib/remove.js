/**
 * 永久删除目录（目前只供 deleteBackups 使用）。
 *
 * Windows 上杀毒、索引器或资源管理器可能短暂持有目录/文件句柄，此时
 * fs.rmSync 的顶层 rmdir 会直接报 EPERM/EBUSY；Node 默认 maxRetries=0，
 * 一次瞬时冲突就会让整批删除中止。附件对象在对象存储里又常带只读属性。
 * 这里先尽力清掉目录树里的只读位，再对同一路径做指数退避重试。
 */
import fs from 'node:fs'
import path from 'node:path'

const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST', 'EMFILE', 'ENFILE', 'EAGAIN'])

/**
 * 清掉目录树里的只读位（仅 Windows 生效；不跟随符号链接/junction）。
 * 只是删除前的尽力而为：清不掉不在这里抛错，交给真正的删除去报告。
 * @param {string} root
 * @returns {number} 被清掉只读位的条目数
 */
export function clearReadOnly(root) {
  if (process.platform !== 'win32') return 0
  let cleared = 0
  const walk = (p) => {
    let st
    try { st = fs.lstatSync(p) } catch { return }
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      let names
      try { names = fs.readdirSync(p) } catch { return }
      for (const name of names) walk(path.join(p, name))
    }
    if ((st.mode & 0o222) === 0) {
      try {
        fs.chmodSync(p, st.isDirectory() ? 0o777 : 0o666)
        cleared += 1
      } catch { /* 删除时若仍失败，由 fs.rm 的错误报告 */ }
    }
  }
  walk(root)
  return cleared
}

/**
 * 删除目录，遇到瞬时占用/只读冲突时重试到成功或次数耗尽。
 * @param {string} target 要永久删除的目录
 * @param {object} [options]
 * @param {number} [options.attempts] 最多尝试次数（含首次）
 * @param {number} [options.baseDelayMs] 首次重试等待
 * @param {number} [options.maxDelayMs] 单次重试等待上限
 * @param {(p: string) => void} [options.rm] 可注入的删除实现（测试用）
 * @param {(ms: number) => Promise<void>} [options.wait] 可注入的等待实现（测试用）
 * @param {(error: Error, attempt: number, delayMs: number) => void} [options.onRetry]
 * @returns {Promise<{ attempts: number }>}
 */
export async function removePathWithRetry(target, options = {}) {
  const {
    attempts = 10,
    baseDelayMs = 150,
    maxDelayMs = 1500,
    rm = (p) => fs.rmSync(p, { recursive: true, force: true }),
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onRetry = null,
  } = options
  if (!Number.isInteger(attempts) || attempts < 1) throw new TypeError('attempts 必须是正整数')

  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    clearReadOnly(target)
    try {
      rm(target)
      return { attempts: attempt }
    } catch (error) {
      lastError = error
      if (error && error.code === 'ENOENT') return { attempts: attempt }
      if (!error || !RETRYABLE.has(error.code) || attempt === attempts) break
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      if (typeof onRetry === 'function') {
        try { onRetry(error, attempt, delayMs) } catch { /* 诊断回调不能影响删除 */ }
      }
      await wait(delayMs)
    }
  }
  throw lastError
}
