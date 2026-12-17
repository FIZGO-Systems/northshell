import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/defaults'
import { SettingsStore } from './settingsStore'

describe('SettingsStore', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xmt-settings-'))
    file = join(dir, 'settings.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps every valid saved key and ignores the rest', () => {
    writeFileSync(file, JSON.stringify({ copyOnSelect: true, fontSize: 'huge', noSuchKey: 1 }))
    const settings = new SettingsStore(file).get()
    expect(settings.copyOnSelect).toBe(true)
    expect(settings.fontSize).toBe(DEFAULT_SETTINGS.fontSize)
    expect(settings).not.toHaveProperty('noSuchKey')
  })

  // Right click used to paste by default (key `rightClickPaste`). It opens the terminal menu now,
  // also for people who never touched the old switch; pasting with it is a choice made anew.
  it('opens the terminal menu on right click after an update, whatever the old switch said', () => {
    writeFileSync(file, JSON.stringify({ rightClickPaste: true }))
    const store = new SettingsStore(file)
    expect(store.get().pasteOnRightClick).toBe(false)

    expect(store.set({ pasteOnRightClick: true }).pasteOnRightClick).toBe(true)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(saved.pasteOnRightClick).toBe(true)
    expect(saved).not.toHaveProperty('rightClickPaste')
    expect(new SettingsStore(file).get().pasteOnRightClick).toBe(true)
  })
})
