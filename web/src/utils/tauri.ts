import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { CloseBehavior } from '../store/prefs';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function invokeRust<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
    throw new Error(msg || `命令执行失败: ${cmd}`);
  }
}

export function getDesktopWindow() {
  if (!isTauriRuntime()) return null;
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export async function revealDesktopWindow(dark: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('reveal_main_window', { dark });
  } catch {
    const win = getDesktopWindow();
    if (win) {
      await win.show().catch(() => {});
      await win.setFocus().catch(() => {});
    }
  }
}

export async function syncDesktopTheme(dark: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('sync_window_theme', { dark });
  } catch {
    // Ignore on non-Windows platforms
  }
}

export async function syncDesktopBehavior(
  minimizeToTray: boolean,
  closeBehavior: CloseBehavior
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('sync_desktop_behavior', { minimizeToTray, closeBehavior });
  } catch {
    // Ignore outside desktop runtime
  }
}

export async function hideDesktopToTray(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('hide_to_tray');
  } catch {
    const win = getDesktopWindow();
    if (win) {
      await win.hide().catch(() => {});
    }
  }
}

export async function quitDesktopApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('quit_app');
  } catch {
    // Ignore outside desktop runtime
  }
}

export async function listenDesktopEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const unlisten = await listen<T>(eventName, (event) => handler(event.payload));
    return unlisten;
  } catch {
    return () => {};
  }
}

export interface DesktopAppMeta {
  version: string;
  installMode: 'msi' | 'nsis' | 'portable' | string;
  repoUrl: string;
  manifestUrl: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tag: string;
  hasUpdate: boolean;
  pubDate: string | null;
  notes: string;
  releaseUrl: string;
  installMode: string;
  assetName: string | null;
  downloadUrl: string | null;
  rawDownloadUrl: string | null;
  sha256: string | null;
  size: number | null;
  mirrorUsed: string;
}

export interface UpdateProgressEvent {
  phase: 'downloading' | 'verifying' | 'installing' | string;
  downloaded: number;
  total: number | null;
  percent: number | null;
}

export async function getDesktopAppMeta(): Promise<DesktopAppMeta | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invokeRust<DesktopAppMeta>('get_app_meta');
  } catch {
    return null;
  }
}

export async function checkDesktopUpdates(mirrorUrl: string): Promise<UpdateCheckResult> {
  return invokeRust<UpdateCheckResult>('check_for_updates', { mirrorUrl });
}

export async function installDesktopUpdate(params: {
  downloadUrl: string;
  assetName: string;
  expectedSha256: string;
  installMode: string;
}): Promise<void> {
  await invokeRust<void>('install_update', params);
}

export function applyMirrorUrl(rawUrl: string, mirror: string): string {
  const trimmed = mirror.trim();
  if (!trimmed) return rawUrl;
  if (trimmed.includes('{url}')) return trimmed.replace('{url}', rawUrl);
  const withScheme =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;
  const prefix = withScheme.endsWith('/') ? withScheme : `${withScheme}/`;
  return `${prefix}${rawUrl}`;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await invokeRust<void>('open_external_url', { url });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
