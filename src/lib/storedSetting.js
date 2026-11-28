import { useEffect, useState } from 'react'

/**
 * useState that is remembered across launches (localStorage).
 * A stored value that is no longer one of `allowed` falls back to the default,
 * so renaming an option never leaves a setting stuck on something invalid.
 *
 * @template T
 * @param {string} key                 localStorage key
 * @param {T} fallback                 default value
 * @param {T[]} [allowed]              valid values (default: any value of the same type)
 * @returns {[T, (v: T | ((prev: T) => T)) => void]}
 */
export function useStoredSetting(key, fallback, allowed) {
  const [value, setValue] = useState(() => {
    try {
      const raw = localStorage.getItem(key)
      if (raw == null) return fallback
      const v = JSON.parse(raw)
      if (allowed ? allowed.includes(v) : typeof v === typeof fallback) return v
    } catch { /* unavailable or not JSON */ }
    return fallback
  })
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* private mode / quota */ }
  }, [key, value])
  return [value, setValue]
}
