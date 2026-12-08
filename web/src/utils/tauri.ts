import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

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
