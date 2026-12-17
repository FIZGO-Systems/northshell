import { describe, expect, it } from 'vitest'
import { parseChoices, withChoice } from './sftpBypass'

describe('remembered answers about working without SFTP', () => {
  it('reads what was saved and drops what it does not understand', () => {
    expect(parseChoices('{"a":"yes","b":"no","c":"maybe","d":1}')).toEqual({ a: 'yes', b: 'no' })
    for (const raw of [null, '', 'not json', '[]', '"yes"', 'null']) expect(parseChoices(raw)).toEqual({})
  })

  it('replaces the answer of a session and keeps the others', () => {
    expect(withChoice({ a: 'yes', b: 'no' }, 'a', 'no')).toEqual({ b: 'no', a: 'no' })
    expect(withChoice({}, 'x', 'yes')).toEqual({ x: 'yes' })
  })

  it('forgets the oldest answers rather than grow without end', () => {
    let choices: Record<string, 'yes' | 'no'> = {}
    for (let i = 0; i < 600; i++) choices = withChoice(choices, `s${i}`, 'yes')
    expect(Object.keys(choices)).toHaveLength(500)
    expect(choices.s0).toBeUndefined()
    expect(choices.s599).toBe('yes')
  })
})
