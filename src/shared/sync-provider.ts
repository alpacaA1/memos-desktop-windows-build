export type SyncProvider = 'webdav' | 'cloudflare';

export const SYNC_PROVIDER_STORAGE_KEY = 'memos_sync_provider';

export function getSyncProvider(): SyncProvider {
  if (typeof window === 'undefined' || !window.localStorage) {
    return 'webdav';
  }
  const raw = window.localStorage.getItem(SYNC_PROVIDER_STORAGE_KEY);
  return raw === 'cloudflare' ? 'cloudflare' : 'webdav';
}

export function setSyncProvider(provider: SyncProvider): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  window.localStorage.setItem(SYNC_PROVIDER_STORAGE_KEY, provider);
  window.dispatchEvent(new Event('memos_sync_provider_changed'));
}
