// Global hotkey resolution. Kept separate so it can be unit tested without
// pulling in Electron.

/** The hotkey the user asked for. */
export const DEFAULT_HOTKEY = 'Ctrl+Alt+J'

/** Used only when the default is already taken by another application. */
export const FALLBACK_HOTKEY = 'Ctrl+Alt+K'

export function resolveHotkey(envValue) {
  const value = typeof envValue === 'string' ? envValue.trim() : ''
  return value === '' ? DEFAULT_HOTKEY : value
}
