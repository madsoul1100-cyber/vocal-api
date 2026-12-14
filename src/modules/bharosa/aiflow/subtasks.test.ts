import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveStepUpdates, toSubtask, type Subtask } from './subtasks.js'

const row = (solution_json: object | null) => ({ id: 't1', title: 'నమోదు చేయండి', status: 'in_progress', solution_json })
const i18n = { en: { title: 'Note it down', steps: ['Write the time'] }, te: { title: 'నమోదు చేయండి', steps: ['సమయం రాయండి'] } }

describe('toSubtask', () => {
  it('picks the title and steps for the requested language', () => {
    const s = toSubtask(row({ who: 'citizen', steps: ['సమయం రాయండి'], i18n }), 'en')
    assert.equal(s.title, 'Note it down')
    assert.deepEqual(s.steps, ['Write the time'])
  })

  it('falls back to the stored language for an older plan or no language', () => {
    assert.equal(toSubtask(row({ steps: ['సమయం రాయండి'] }), 'en').title, 'నమోదు చేయండి')
    assert.deepEqual(toSubtask(row({ steps: ['సమయం రాయండి'], i18n }), undefined).steps, ['సమయం రాయండి'])
  })

  it('maps status and defaults', () => {
    assert.equal(toSubtask({ ...row(null), status: 'closed' }).status, 'done')
    assert.equal(toSubtask(row(null)).uncertain, true)
  })
})

const sub = (id: string, status: Subtask['status']): Subtask => ({ id, title: id, status, who: 'citizen', steps: [], uncertain: false })

describe('resolveStepUpdates', () => {
  const plan = [sub('a', 'open'), sub('b', 'open'), sub('c', 'done')]
  it('maps 1-based step numbers to subtask ids', () => {
    assert.deepEqual(resolveStepUpdates(plan, [{ step: 2, status: 'skipped' }]), [{ id: 'b', status: 'skipped' }])
  })
  it('drops unknown steps, repeats and changes that do nothing', () => {
    const out = resolveStepUpdates(plan, [
      { step: 9, status: 'done' }, { step: 3, status: 'done' }, { step: 1, status: 'done' }, { step: 1, status: 'skipped' },
    ])
    assert.deepEqual(out, [{ id: 'a', status: 'done' }])
  })
  it('lets a finished step be reopened', () => {
    assert.deepEqual(resolveStepUpdates(plan, [{ step: 3, status: 'open' }]), [{ id: 'c', status: 'open' }])
  })
})
