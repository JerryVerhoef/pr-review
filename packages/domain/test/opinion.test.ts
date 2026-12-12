import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type Decision, impact, type Finding, lowerSeverity, magoRuleCandidate, PrOpinion, rankFindings, visibleMagoRuleCandidate } from '../src/index.ts'

let n = 0
const f = (over: Partial<Finding>): Finding => ({
  severity: 'should',
  axis: 'standards',
  kind: 'design',
  title: 't',
  take: 'x',
  evidence: [],
  alternative: null,
  comment: null,
  anchor: null,
  handledIn: null,
  id: `f${n++}`,
  pr: 10,
  decisionId: null,
  verified: true,
  ...over,
})
const ids = (fs: Finding[]) => fs.map((x) => x.id)

describe('rankFindings', () => {
  it('puts blocks before should before ask', () => {
    const r = rankFindings([f({ id: 'a', severity: 'ask' }), f({ id: 'b', severity: 'blocks' }), f({ id: 'c' })], [10])
    expect(ids(r)).toEqual(['b', 'c', 'a'])
  })

  it('within a severity keeps bottom-of-stack PRs first', () => {
    const r = rankFindings([f({ id: 'a', pr: 11 }), f({ id: 'b', pr: 10 })], [10, 11])
    expect(ids(r)).toEqual(['b', 'a'])
  })

  it('within one PR keeps input order', () => {
    const r = rankFindings([f({ id: 'a' }), f({ id: 'b' }), f({ id: 'c' })], [10])
    expect(ids(r)).toEqual(['a', 'b', 'c'])
  })

  it('sinks handled findings below every unhandled one', () => {
    const r = rankFindings([f({ id: 'a', severity: 'blocks', handledIn: 11 }), f({ id: 'b', severity: 'ask' })], [10, 11])
    expect(ids(r)).toEqual(['b', 'a'])
  })
})

describe('lowerSeverity', () => {
  it('steps down and stops at ask', () => {
    expect(['blocks', 'should', 'ask'].map((s) => lowerSeverity(s as never))).toEqual(['should', 'ask', 'ask'])
  })
})

describe('magoRuleCandidate', () => {
  const hint = f({
    magoRule: 'cyclomatic-complexity',
    evidence: [{ ref: 'head', path: 'src/Price.php', line: 12, quote: 'function price' }],
  })
  it('accepts a supported hint with PHP head evidence', () => {
    expect(magoRuleCandidate(hint)).toBe('cyclomatic-complexity')
  })
  it('respects auto, on, and off without changing eligibility', () => {
    expect(visibleMagoRuleCandidate(hint, 'auto')).toBeUndefined()
    expect(visibleMagoRuleCandidate({ ...hint, magoConfigured: true }, 'auto')).toBe('cyclomatic-complexity')
    expect(visibleMagoRuleCandidate(hint, 'on')).toBe('cyclomatic-complexity')
    expect(visibleMagoRuleCandidate({ ...hint, magoConfigured: true }, 'off')).toBeUndefined()
    expect(visibleMagoRuleCandidate({ ...hint, magoRule: 'unknown' }, 'on')).toBeUndefined()
  })
  it('suppresses guessed rules, unverified findings, spec findings, and non-PHP evidence', () => {
    for (const over of [
      { magoRule: 'made-up-rule' }, { verified: false }, { axis: 'spec' },
      { evidence: [{ ref: 'head', path: 'src/Price.ts', line: 12, quote: 'function price' }] },
      { evidence: [{ ref: 'base', path: 'src/Price.php', line: 12, quote: 'function price' }] },
    ] satisfies Partial<Finding>[]) expect(magoRuleCandidate({ ...hint, ...over })).toBeUndefined()
  })
})

describe('PrOpinion', () => {
  it('round-trips through JSON', () => {
    const opinion: PrOpinion = {
      headSha: 'abc',
      ticket: null,
      ticketNote: '',
      decisions: [{ decisionId: 'd', authorCase: 'c', checked: null, findings: [f({ anchor: { path: 'a.ts', line: 1 } })], deep: false }],
      stackHeads: { '11': 'def' },
    }
    const json = JSON.stringify(Schema.encodeSync(PrOpinion)(opinion))
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(PrOpinion))(json)).toEqual(opinion)
  })
})

it('impact marks architecture and risky reasons high', () => {
  const d = (lens: Decision['lens'], reason: Decision['reason']) => ({ lens, reason }) as Decision
  expect(impact(d('architecture', 'config'))).toBe('high')
  for (const r of ['shared-layer', 'data-model', 'permissions', 'departs', 'duplicate', 'dependency'] as const) expect(impact(d('quality', r))).toBe('high')
  expect(impact(d('quality', 'convention'))).toBe('low')
  expect(impact(d('ui', 'config'))).toBe('low')
})
