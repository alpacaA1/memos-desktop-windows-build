#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const profile = process.argv[2] || 'a'
if (!['a', 'b'].includes(profile) || process.argv.length > 3) {
  throw new Error('用法：node scripts/launch-webdav-preview.mjs [a|b]')
}
const project = resolve(fileURLToPath(new URL('..', import.meta.url)))
const base = join(tmpdir(), `memos-sync-preview-${process.getuid?.() ?? 'user'}`)
const home = join(base, `profile-${profile}`)
mkdirSync(base, { recursive: true, mode: 0o700 })
mkdirSync(home, { recursive: true })
if ([base, home].some((path) => lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory())
    || !realpathSync(home).startsWith(`${realpathSync(tmpdir())}${sep}`)) {
  throw new Error('隔离档案目录检查失败，预览版未启动')
}
const configRoot = mkdtempSync(join(tmpdir(), 'memos-sync-preview-config-'))
const config = join(configRoot, 'tauri.preview.json')
const defaultKeychain = spawnSync('security', ['default-keychain', '-d', 'user'], { encoding: 'utf8' })
const keychainPath = defaultKeychain.stdout?.trim().replace(/^"|"$/g, '')
if (defaultKeychain.status !== 0 || !keychainPath || !lstatSync(keychainPath).isFile()) {
  throw new Error('无法定位当前 macOS 登录钥匙串，预览版未启动')
}
writeFileSync(config, JSON.stringify({
  productName: 'Memos Sync Preview',
  identifier: 'com.memos.desktop.syncpreview',
}))

const build = spawnSync('npx', ['tauri', 'build', '--debug', '--no-bundle', '--config', config], {
  cwd: project, stdio: 'inherit', timeout: 600_000,
})
if (build.error || build.status !== 0) throw build.error || new Error(`预览版构建失败：${build.status}`)

const binary = join(project, 'src-tauri', 'target', 'debug', 'memos-desktop')
const child = spawn(binary, [], {
  cwd: project,
  env: { ...process.env, HOME: home, MEMOS_PREVIEW_KEYCHAIN_PATH: realpathSync(keychainPath) },
  stdio: 'inherit',
})
console.log(`隔离档案 ${profile.toUpperCase()} 已启动；资料目录：${home}`)
console.log('请在应用设置 → 坚果云同步中输入账号和第三方应用密码。关闭此预览进程后再打开另一个档案。')
process.on('SIGINT', () => child.kill('SIGTERM'))
process.on('SIGTERM', () => child.kill('SIGTERM'))
child.on('exit', (code, signal) => { process.exitCode = signal ? 0 : code ?? 1 })
