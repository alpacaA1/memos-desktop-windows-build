import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = resolve(fileURLToPath(new URL('..', import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'memos-desktop-fault-drill-'))
const home = join(root, 'home')
mkdirSync(home)
const config = join(root, 'tauri.fault-drill.json')
writeFileSync(config, JSON.stringify({
  identifier: 'com.memos.desktop.faultdrill',
  app: { windows: [] },
}))

const build = spawnSync('npx', ['tauri', 'build', '--debug', '--no-bundle', '--config', config], {
  cwd: project, stdio: 'inherit', timeout: 600_000,
})
if (build.error || build.status !== 0) throw build.error || new Error(`桌面构建失败：${build.status}`)

const binary = join(project, 'src-tauri', 'target', 'debug', 'memos-desktop')
const environment = { ...process.env, HOME: home, MEMOS_FAULT_DRILL_ROOT: root }
const delay = (ms) => new Promise((done) => setTimeout(done, ms))

function launch(phase) {
  const child = spawn(binary, [], {
    cwd: project,
    env: { ...environment, MEMOS_FAULT_DRILL_PHASE: phase },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let errors = ''
  let exited = false
  child.stderr.on('data', (chunk) => { errors += chunk.toString() })
  child.on('exit', () => { exited = true })
  return { child, errors: () => errors, exited: () => exited }
}

async function waitFor(file, process, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
    if (process.exited()) throw new Error(`桌面进程提前退出：${process.errors()}`)
    await delay(100)
  }
  throw new Error(`等待桌面进程超时：${process.errors()}`)
}

async function stop(process, signal) {
  process.child.kill(signal)
  await new Promise((done) => process.child.once('exit', done))
}

let current
try {
  current = launch('crash')
  const paused = await waitFor(join(root, 'paused.json'), current)
  if (!paused.target.startsWith(`${home}/`) || !paused.temporary.startsWith(`${home}/`)
      || existsSync(paused.target) || !existsSync(paused.temporary)) {
    throw new Error('强退前的临时文件状态或隔离路径不正确')
  }
  await stop(current, 'SIGKILL')
  current = null
  if (existsSync(paused.target)) throw new Error('强退后出现了未完整发布的事务')

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const resultFile = join(root, 'result.json')
    if (existsSync(resultFile)) unlinkSync(resultFile)
    current = launch('verify')
    const result = await waitFor(resultFile, current)
    if (result.status !== 'verified' || result.sequence !== 1
        || result.recordId !== 'fault-drill-tag'
        || !result.appDataDir.startsWith(`${home}/`)) {
      throw new Error(`重启读回不一致：${JSON.stringify(result)}`)
    }
    await stop(current, 'SIGTERM')
    current = null
  }
  console.log(`桌面应用强退与两次重启验证通过；隔离数据保留在 ${root}`)
} finally {
  if (current && current.child.exitCode === null) current.child.kill('SIGKILL')
}
