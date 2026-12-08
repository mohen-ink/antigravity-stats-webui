export type ThemeMode = 'dark' | 'light';

export interface UserPrefs {
  theme: ThemeMode;
  pollIntervalMs: number; // 0 = paused, 5000, 15000, 30000
  contextLimits: Record<string, number>; // modelKey -> custom reference context limit
}

const STORAGE_KEY = 'ag_stats_webui_prefs_v1';

const DEFAULT_PREFS: UserPrefs = {
  theme: 'dark',
  pollIntervalMs: 5000,
  contextLimits: {},
};

export function loadPrefs(): UserPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return {
      theme: parsed?.theme === 'light' ? 'light' : 'dark',
      pollIntervalMs: [0, 5000, 15000, 30000].includes(Number(parsed?.pollIntervalMs))
        ? Number(parsed.pollIntervalMs)
        : 5000,
      contextLimits: parsed?.contextLimits && typeof parsed.contextLimits === 'object'
        ? parsed.contextLimits
        : {},
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: UserPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

export function resolveEffectiveContextLimit(
  modelKey: string,
  defaultLimit: number,
  overrides: Record<string, number>
): { limit: number; isCustom: boolean } {
  const clean = String(modelKey || '').toLowerCase();
  const base = clean.split(':')[0];
  if (overrides[clean] && overrides[clean] > 0) {
    return { limit: overrides[clean], isCustom: true };
  }
  if (overrides[base] && overrides[base] > 0) {
    return { limit: overrides[base], isCustom: true };
  }
  return { limit: defaultLimit || 200000, isCustom: false };
}
