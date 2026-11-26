import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), sync: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('../shared/webdav-sync', () => ({ syncWebDavOnce: mocks.sync }))
vi.mock('../shared/settings', () => ({ getSettings: async () => ({ localMemosDir: '/private/memos' }) }))
import { createMobileSync } from './mobile-sync'

const report = { uploaded: 1, remaining: 0, imported: 1, totalRemote: 1, markdownFailures: 0, conflicts: 0 }
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks()
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true })
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  mocks.invoke.mockImplementation(async (command: string) => command === 'get_webdav_credential_status' ? { configured: true, username: 'test@example.com' } : [])
  mocks.sync.mockResolvedValue(report)
})
afterEach(() => { Reflect.deleteProperty(window, '__TAURI_INTERNALS__'); vi.useRealTimers(); vi.restoreAllMocks() })

describe('mobile foreground synchronization', () => {
  it('takes a lock before the first await, so concurrent manual requests only synchronize once', async () => {
    const controller = createMobileSync(() => undefined)
    const first = controller.sync()
    await expect(controller.sync()).rejects.toThrow('正在连接或同步')
    await first
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    controller.dispose()
  })
  it('holds the same lock during credential verification and refuses changes during it', async () => {
    let finish!: () => void
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'save_webdav_credentials') await new Promise<void>((resolve) => { finish = resolve })
      return command === 'get_webdav_credential_status' ? { configured: true, username: 'test@example.com' } : []
    })
    const controller = createMobileSync(() => undefined)
    const connect = controller.connect('test@example.com', 'temporary-test-password')
    await expect(controller.sync()).rejects.toThrow('正在连接或同步')
    await expect(controller.disconnect()).rejects.toThrow('正在连接或同步')
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'clear_webdav_credentials')).toBe(false)
    finish(); await connect
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    controller.dispose()
  })
  it('never starts a scheduled synchronization while the app is in the background', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    const controller = createMobileSync(() => undefined)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(mocks.sync).not.toHaveBeenCalled()
    controller.dispose()
  })
  it('throttles passive foreground focus syncs within the 3-minute cooldown when nothing is pending', async () => {
    const controller = createMobileSync(() => undefined)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.sync).toHaveBeenCalledTimes(2)
    controller.dispose()
  })
})
