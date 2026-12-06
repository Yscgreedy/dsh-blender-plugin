import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { newestSource } from '../../../scripts/ensure-build.mjs'
import { PKG_ROOT } from '../../helpers/pkg'

/**
 * `src/client/index.js` 是浏览器 bundle 的**源**（build-client 原样拷成 `lib/client.js`）。
 * 新鲜度检查原先只盯 .ts / .mjs / .json：只改客户端时 lib/ 被当成「还新」，面板测试就会跑在
 * 旧产物上 —— 2026-12-05 改面板时撞上了（新测试一直报旧行为，像是没生效）。
 */
describe('ensure-build freshness', () => {
  it('counts a .js source under the watched dirs as a build input', () => {
    const probe = path.join(
      PKG_ROOT,
      'tests',
      'helpers',
      '.freshness-probe-' + String(process.pid) + '.js',
    )
    fs.writeFileSync(probe, '// probe\n')
    try {
      const mtime = fs.statSync(probe).mtimeMs
      expect(newestSource()).toBeGreaterThanOrEqual(mtime)
    } finally {
      fs.rmSync(probe, { force: true })
    }
  })
})
