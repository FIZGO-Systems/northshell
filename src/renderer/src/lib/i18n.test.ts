import { describe, expect, it } from 'vitest'
import { en, LANGUAGE_NAMES, makeT, translator, type I18nKey } from './i18n'
import { hu } from './i18n.hu'

/** `{name}` is filled in when the string is shown; `{{name}}` is text the user reads as it is. */
function placeholders(text: string): string[] {
  return [...text.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]).sort()
}

describe('translator', () => {
  it('fills in the values of a string', () => {
    expect(translator({ imported: 'Importálva: {n}' })('imported', { n: 3 })).toBe('Importálva: 3')
  })

  it('shows a string the language lacks in English', () => {
    const t = translator({ save: 'Mentés' })
    expect(t('save')).toBe('Mentés')
    expect(t('cancel')).toBe(en.cancel)
    expect(t('imported', { n: 2 })).toBe('Imported sessions: 2')
  })
})

describe('languages', () => {
  it('offers Hungarian under its own name', () => {
    expect(LANGUAGE_NAMES.hu).toBe('Magyar')
    expect(makeT('hu')('settings')).toBe('Beállítások')
    expect(makeT('en')('settings')).toBe('Settings')
  })
})

describe('Hungarian', () => {
  const entries = Object.entries(hu) as [I18nKey, string][]

  it('translates only strings that exist, and none to nothing', () => {
    for (const [key, text] of entries) {
      expect(en, key).toHaveProperty(key)
      expect(text.trim(), key).not.toBe('')
    }
  })

  it('keeps the values a string is filled in with', () => {
    for (const [key, text] of entries) expect(placeholders(text), key).toEqual(placeholders(en[key]))
  })

  it('keeps the last word of the welcome title for the coloured part', () => {
    expect(hu.welcomeTitle?.split(' ').length).toBeGreaterThan(1)
  })
})
