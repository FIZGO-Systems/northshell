/**
 * The user's answer to "this server has no SFTP — reach the files with shell commands instead?".
 * For a saved session it is kept across restarts; for a quick connection only while its tab lives.
 */

export type BypassChoice = 'yes' | 'no'

const STORAGE_KEY = 'xmt.sftp.bypass'
const MAX_REMEMBERED = 500

export function parseChoices(raw: string | null): Record<string, BypassChoice> {
  if (!raw) return {}
  try {
    const data: unknown = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const out: Record<string, BypassChoice> = {}
    for (const [key, value] of Object.entries(data)) if (value === 'yes' || value === 'no') out[key] = value
    return out
  } catch {
    return {}
  }
}

/** The newest answers win when the list grows past its limit. */
export function withChoice(choices: Record<string, BypassChoice>, sessionId: string, choice: BypassChoice): Record<string, BypassChoice> {
  const { [sessionId]: _old, ...rest } = choices
  const entries = [...Object.entries(rest), [sessionId, choice] as const]
  return Object.fromEntries(entries.slice(-MAX_REMEMBERED))
}

const perTab = new Map<string, BypassChoice>()
const asked = new Set<string>()

function read(): Record<string, BypassChoice> {
  try {
    return parseChoices(localStorage.getItem(STORAGE_KEY))
  } catch {
    return {}
  }
}

export function bypassChoice(tabId: string, sessionId: string | undefined): BypassChoice | undefined {
  return perTab.get(tabId) ?? (sessionId ? read()[sessionId] : undefined)
}

export function rememberBypass(tabId: string, sessionId: string | undefined, choice: BypassChoice): void {
  perTab.set(tabId, choice)
  if (!sessionId) return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withChoice(read(), sessionId, choice)))
  } catch {
    // Without storage the answer lasts as long as the tab.
  }
}

/** True the first time it is called for a tab: the question pops up once, not on every visit to the tab. */
export function firstAsk(tabId: string): boolean {
  if (asked.has(tabId)) return false
  asked.add(tabId)
  return true
}
