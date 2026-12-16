import { describe, expect, it } from 'vitest'
import { isPlainFileName, suggestArchiveName, withArchiveExtension } from './archiveName'

describe('isPlainFileName', () => {
  it('accepts ordinary names, odd ones included', () => {
    for (const name of ['logs', 'my file.txt', "it's", '-rf', '$(id)', '.env', 'файл', 'a'.repeat(255)]) {
      expect(isPlainFileName(name), name).toBe(true)
    }
  })

  it('refuses paths, the folder itself and its parent, and control characters', () => {
    for (const name of ['', '.', '..', 'a/b', '/etc', 'a\nb', 'a\tb', 'a\0b', 'a\x7f']) {
      expect(isPlainFileName(name), JSON.stringify(name)).toBe(false)
    }
  })

  it('counts the length in bytes, as file systems do', () => {
    expect(isPlainFileName('a'.repeat(256))).toBe(false)
    expect(isPlainFileName('я'.repeat(127))).toBe(true)
    expect(isPlainFileName('я'.repeat(128))).toBe(false)
  })
})

describe('withArchiveExtension', () => {
  it('adds .tar.gz to a bare name', () => {
    expect(withArchiveExtension('backup')).toBe('backup.tar.gz')
    expect(withArchiveExtension('  site 2026 ')).toBe('site 2026.tar.gz')
    expect(withArchiveExtension('report.pdf')).toBe('report.pdf.tar.gz')
    expect(withArchiveExtension('backup.')).toBe('backup.tar.gz')
  })

  it('keeps a name that already says what it is', () => {
    expect(withArchiveExtension('backup.tar.gz')).toBe('backup.tar.gz')
    expect(withArchiveExtension('backup.TAR.GZ')).toBe('backup.TAR.GZ')
    expect(withArchiveExtension('backup.tgz')).toBe('backup.tgz')
  })

  it('does not take half an extension for the whole', () => {
    expect(withArchiveExtension('backup.tar')).toBe('backup.tar.tar.gz')
    expect(withArchiveExtension('backup.gz')).toBe('backup.gz.tar.gz')
  })
})

describe('suggestArchiveName', () => {
  it('names the archive of one item after the item', () => {
    expect(suggestArchiveName(['logs'], '/var', [])).toBe('logs.tar.gz')
    expect(suggestArchiveName(['report.pdf'], '/home/alex', [])).toBe('report.pdf.tar.gz')
  })

  it('names the archive of several items after the folder they are in', () => {
    expect(suggestArchiveName(['a', 'b'], '/srv/www', [])).toBe('www.tar.gz')
    expect(suggestArchiveName(['a', 'b'], '/srv/www/', [])).toBe('www.tar.gz')
    expect(suggestArchiveName(['a', 'b'], '/', [])).toBe('archive.tar.gz')
  })

  it('offers a name that is still free', () => {
    expect(suggestArchiveName(['logs'], '/var', ['logs', 'logs.tar.gz'])).toBe('logs-2.tar.gz')
    expect(suggestArchiveName(['logs'], '/var', ['logs.tar.gz', 'logs-2.tar.gz'])).toBe('logs-3.tar.gz')
  })
})
