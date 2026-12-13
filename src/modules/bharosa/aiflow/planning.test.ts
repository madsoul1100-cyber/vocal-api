import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AdvisorSchema, PlannerSchema, renderPlanI18n } from './planning.js'

describe('planner and advisor schemas', () => {
  it('accepts a plan that carries the other-language text', () => {
    const r = PlannerSchema.parse({ subtasks: [{ title: 'Collect proof', who: 'citizen', alt: { title: 'ఆధారాలు సేకరించండి' } }] })
    assert.equal(r.subtasks[0].alt?.title, 'ఆధారాలు సేకరించండి')
    assert.equal(r.subtasks[0].alt?.description, '')
  })

  it('still accepts a plan without it, so a model that omits it never fails the case', () => {
    assert.equal(PlannerSchema.parse({ subtasks: [{ title: 'Collect proof' }] }).subtasks[0].alt, undefined)
    assert.equal(AdvisorSchema.parse({ advice: [{ index: 0, steps: ['Take a photo'] }] }).advice[0].alt_steps, undefined)
  })

  it('keeps alt_steps next to steps', () => {
    const r = AdvisorSchema.parse({ advice: [{ index: 0, steps: ['Take a photo'], alt_steps: ['ఫోటో తీయండి'] }] })
    assert.deepEqual(r.advice[0].alt_steps, ['ఫోటో తీయండి'])
  })

  it('renders the plan message in both languages, each with its own steps', () => {
    const plan = PlannerSchema.parse({ subtasks: [{ title: 'Collect proof', alt: { title: 'ఆధారాలు సేకరించండి' } }] })
    const advice = AdvisorSchema.parse({ advice: [{ index: 0, steps: ['Take a photo'], alt_steps: ['ఫోటో తీయండి'] }] })
    const m = renderPlanI18n('en', plan, advice)
    assert.ok(m?.en.includes('Collect proof') && m.en.includes('Take a photo'))
    assert.ok(m?.te.includes('ఆధారాలు సేకరించండి') && m.te.includes('ఫోటో తీయండి'))
  })

  it('gives no bilingual message when a step lacks the other-language title', () => {
    assert.equal(renderPlanI18n('en', PlannerSchema.parse({ subtasks: [{ title: 'Collect proof' }] }), null), undefined)
  })
})
