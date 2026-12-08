/**
 * Offline checks for Bharosa electricity features + manager 17 Nov regression.
 *
 *   npx tsx scripts/electricity-unit-checks.ts
 */
import assert from 'node:assert/strict'
import { explainAllCharges } from '../src/modules/bharosa/electricity/charges.js'
import {
  compareServiceIdentity,
  estimateNextBill,
  estimateSentence,
  forecastEnabled,
  mergeHistoryForService,
  normalizeServiceNo,
  usageChangeSentence,
} from '../src/modules/bharosa/electricity/billMath.js'
import {
  applyBillCorrection,
  parseBillOcrJson,
  parseBillTextFallback,
  parseCorrectionMessage,
  parseCorrectionNumber,
} from '../src/modules/bharosa/electricity/billOcr.js'
import {
  detectsBillFeature,
  detectsConnectionFeature,
  handleElectricityTurn,
} from '../src/modules/bharosa/electricity/flow.js'
import { canonicalizeLabel, explainFromKb, matchKbRecord } from '../src/modules/bharosa/electricity/kb.js'
import { answerChargeQuestion, buildFirstBillReply, userFacingField } from '../src/modules/bharosa/electricity/kbExplain.js'
import {
  findNearestPole,
  isInsideTelangana,
  parseConnectionType,
  parseLoadKw,
  suggestLoadFromAppliances,
} from '../src/modules/bharosa/electricity/newConnection.js'
import { matchPlaybook } from '../src/modules/bharosa/guide/playbooks.js'
import {
  SPECIMEN_DOMESTIC_A,
  SPECIMEN_DOMESTIC_B,
  SPECIMEN_SYNTHETIC_240_PREV,
  SPECIMEN_SYNTHETIC_280,
} from './fixtures/tgspdcl-public-bills.js'

let passed = 0
function check(label: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`ok   ${label}`)
    })
    .catch((err) => {
      console.error(`FAIL ${label}\n     ${err instanceof Error ? err.message : err}`)
      process.exitCode = 1
    })
}

async function main() {
  await check('detects bill / connection phrases', () => {
    assert.equal(detectsBillFeature('Explain my electricity bill'), true)
    assert.equal(detectsConnectionFeature('New electricity connection'), true)
  })

  await check('playbook hints', () => {
    assert.equal(matchPlaybook('Explain my electricity bill')?.playbook.id, 'power_bill_explain')
    assert.equal(matchPlaybook('New electricity connection')?.playbook.id, 'power_new_connection')
  })

  // ---- TC-02b: ED vs ED INTEREST never share wording ----
  await check('TC-02b ED and ED INTEREST are separate KB records', () => {
    const duty = matchKbRecord('ELECTRICITY DUTY')
    const edint = matchKbRecord('ED INTEREST')
    const edint2 = matchKbRecord('EDINT')
    assert.equal(duty?.id, 'kb-electricity-duty')
    assert.equal(edint?.id, 'kb-ed-interest')
    assert.equal(edint2?.id, 'kb-ed-interest')
    assert.notEqual(duty!.id, edint!.id)
    const dBody = explainFromKb('ELECTRICITY DUTY', 4.98, 'en').body
    const iBody = explainFromKb('ED INTEREST', 0.03, 'en').body
    assert.match(iBody, /interest/i)
    assert.ok(!/main charge for the electricity units/i.test(iBody))
    assert.ok(dBody !== iBody)
  })

  // ---- TC-03: label flicker canonicalization ----
  await check('TC-03 BCD/RCD SURCHARGES canonicalize toward ACD', () => {
    assert.equal(canonicalizeLabel('BCD SURCHARGES'), 'ACD SURCHARGES')
    assert.equal(canonicalizeLabel('RCD SURCHARGES'), 'ACD SURCHARGES')
    assert.equal(matchKbRecord('ACD SURCHARGES')?.id, 'kb-acd-surcharges')
    // Must NOT inherit ACD DUE deposit wording
    const body = explainFromKb('ACD SURCHARGES', 10, 'en').body
    assert.match(body, /not available|printed|will not invent/i)
    assert.ok(!/additional consumption deposit \(ACD\) due/i.test(body))
  })

  // ---- Public domestic specimen parse ----
  await check('public domestic specimen A parses with key lines', () => {
    const r = parseBillTextFallback(SPECIMEN_DOMESTIC_A)
    assert.ok(r)
    assert.equal(r!.units, 83)
    assert.equal(r!.total_inr, 302)
    assert.ok(r!.charges.some((c) => /ENERGY/i.test(c.label)))
    assert.ok(r!.charges.some((c) => /ELECTRICITY DUTY|DUTY/i.test(c.label)))
    assert.ok(r!.charges.some((c) => /ED INTEREST|INTEREST ON ED/i.test(c.label)))
    assert.ok(r!.charges.some((c) => /GRUHA|SUBSIDY/i.test(c.label)))
    assert.ok(r!.charges.some((c) => /SURCHARGE/i.test(c.label)))
  })

  await check('public domestic specimen B parses', () => {
    const r = parseBillTextFallback(SPECIMEN_DOMESTIC_B)
    assert.ok(r)
    assert.equal(r!.units, 70)
    assert.equal(r!.service_no, '102629545')
  })

  await check('SUBSIDY never equated to Gruha Jyothi', () => {
    const sub = explainFromKb('SUBSIDY', 100, 'en')
    assert.match(sub.body, /never|not|printed|credit/i)
    assert.ok(!/eligible|scheme rules/i.test(sub.body))
    const gj = explainFromKb('GRUHA JYOTHI SUBSIDY', 244, 'en')
    assert.equal(matchKbRecord('GRUHA JYOTHI')?.id, 'kb-gruha-jyothi')
    assert.ok(gj.body.includes('244') || /Gruha|subsidy/i.test(gj.body))
  })

  await check('true-up disabled: amount shown, no rates', () => {
    const ex = explainFromKb('TRUE-UP CHARGES', 50, 'en')
    assert.equal(ex.status, 'disabled')
    assert.match(ex.body, /50|TRUE-UP|true-up/i)
    assert.ok(!/30 paise|50 paise|two and a half years/i.test(ex.body))
  })

  // ---- TC-04: correction keeps other values; no internal keys ----
  await check('TC-04 Fix units keeps total and charges; user-facing field names', async () => {
    assert.equal(userFacingField('total_inr', 'en'), 'total')
    assert.ok(!userFacingField('total_inr', 'en').includes('_'))

    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({
      state: start!.state,
      lang: 'en',
      text: SPECIMEN_SYNTHETIC_280,
    })
    assert.equal(read!.ui?.stage, 'confirm')
    assert.match(read!.reply, /280/)
    assert.match(read!.reply, /1773|1636/)
    assert.ok(!/total_inr/.test(read!.reply))

    const fixed = await handleElectricityTurn({
      state: read!.state,
      lang: 'en',
      text: 'Fix units 1263',
    })
    assert.match(fixed!.reply, /1263/)
    assert.match(fixed!.reply, /1773|1636/) // other values kept
    assert.ok(!/total_inr/.test(fixed!.reply))
  })

  // ---- TC-07b: different service numbers never merge ----
  await check('TC-07b different service numbers blocked', async () => {
    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const a = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_DOMESTIC_A })
    const ok = await handleElectricityTurn({ state: a!.state, lang: 'en', text: 'Correct' })
    assert.equal(ok!.ui?.stage, 'explained')

    const b = await handleElectricityTurn({ state: ok!.state, lang: 'en', text: SPECIMEN_DOMESTIC_B })
    assert.equal(b!.ui?.stage, 'confirm')
    const tryMerge = await handleElectricityTurn({ state: b!.state, lang: 'en', text: 'Correct' })
    assert.match(tryMerge!.reply, /Same connection|different|history is for/i)
    assert.ok(tryMerge!.state && 'pending_foreign' in tryMerge!.state && tryMerge!.state.pending_foreign)
    assert.equal(tryMerge!.ui?.stage, 'confirm_service')
  })

  await check('mergeHistoryForService rejects cross-account', () => {
    const r = mergeHistoryForService(
      [{ period: 'Dec 2024', units: 83, total_inr: 302, service_no: '103813630' }],
      '103813630',
      { period: 'Feb 2026', units: 70, total_inr: 244, service_no: '102629545' },
    )
    assert.equal(r.ok, false)
  })

  await check('normalizeServiceNo strips spaces', () => {
    assert.equal(normalizeServiceNo('0101 10622'), '010110622')
  })

  await check('Issue 1 SC/USC overlap and near-mismatch', () => {
    assert.equal(compareServiceIdentity(['2101002583'], ['2101002583', '111120611']), 'same')
    assert.equal(compareServiceIdentity(['111120611'], ['111170611']), 'near')
    assert.equal(compareServiceIdentity(['103813630'], ['102629545']), 'different')
    const near = mergeHistoryForService(
      [{ period: 'Sep', units: 1, total_inr: 1, service_no: '111120611' }],
      '111120611',
      { period: 'Oct', units: 2, total_inr: 2, service_no: '111170611' },
    )
    assert.equal(near.ok, false)
    if (!near.ok) assert.equal(near.reason, 'near_service')
  })

  // ---- Labelled forecast ON by default (Issue 7 / challenge #13) ----
  await check('Issue 7 labelled next-bill estimate from recent range', async () => {
    assert.equal(forecastEnabled(), true)
    const est = estimateNextBill([
      { period: 'a', units: 100, total_inr: 1000, service_no: '1' },
      { period: 'b', units: 120, total_inr: 1200, service_no: '1' },
      { period: 'c', units: 110, total_inr: 1100, service_no: '1' },
    ])
    assert.ok(est)
    assert.equal(est!.low_inr, 1000)
    assert.equal(est!.high_inr, 1200)
    assert.match(estimateSentence(est, 'en'), /estimate|min–max|not an official/i)

    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const prev = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_240_PREV })
    const prevOk = await handleElectricityTurn({ state: prev!.state, lang: 'en', text: 'Correct' })
    const curr = await handleElectricityTurn({ state: prevOk!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const done = await handleElectricityTurn({ state: curr!.state, lang: 'en', text: 'Correct' })
    // Only 2 months — ask for more, do not invent a seasonal forecast
    assert.match(done!.reply, /at least 3 months|I have 2|Send more/i)
  })

  // ---- First-message shape + no complaint ----
  await check('first-message shape and no complaint offer', async () => {
    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const done = await handleElectricityTurn({ state: read!.state, lang: 'en', text: 'Correct' })
    assert.match(done!.reply, /bill this month|1773/i)
    assert.match(done!.reply, /280 units|1636/i)
    assert.ok(!/Each charge in plain words/i.test(done!.reply))
    assert.match(done!.reply, /does not file a complaint/i)

    const complaint = await handleElectricityTurn({
      state: done!.state,
      lang: 'en',
      text: 'Please file a complaint and follow up',
    })
    assert.match(complaint!.reply, /do not file|1912/i)
  })

  await check('RT-02 mid-confirm charge question resumes', async () => {
    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const q = await handleElectricityTurn({ state: read!.state, lang: 'en', text: 'What is fixed charge?' })
    assert.match(q!.reply, /fixed|connection load|monthly/i)
    assert.match(q!.reply, /looks right|corrected value|Back to your bill/i)
    assert.equal(q!.ui?.stage, 'confirm')
  })

  await check('Issue 2 typed corrections units 310 not 301', async () => {
    assert.equal(parseCorrectionNumber('310 not 301'), 310)
    assert.equal(parseCorrectionNumber('310'), 310)
    const intent = parseCorrectionMessage('units 310 not 301')
    assert.ok(intent)
    assert.equal(intent!.field, 'units')
    const base = parseBillTextFallback(SPECIMEN_SYNTHETIC_280)!
    const next = applyBillCorrection(base, 'units', '310 not 301')
    assert.equal(next.units, 310)
    assert.equal(next.total_inr, base.total_inr)

    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const fixed = await handleElectricityTurn({ state: read!.state, lang: 'en', text: 'units 310 not 301' })
    assert.match(fixed!.reply, /310/)
    assert.ok(!/\bunits:\s*1\b/i.test(fixed!.reply))
    const svc = await handleElectricityTurn({
      state: fixed!.state,
      lang: 'en',
      text: 'service number is 111120611 not 111170611',
    })
    assert.match(svc!.reply, /111120611/)
    assert.ok(!/service number:\s*not\b/i.test(svc!.reply))
  })

  await check('Issue 3 follow-up after explain stays in context', async () => {
    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const done = await handleElectricityTurn({ state: read!.state, lang: 'en', text: 'Correct' })
    const q = await handleElectricityTurn({ state: done!.state, lang: 'en', text: 'What is the fixed charge?' })
    assert.match(q!.reply, /fixed|monthly|load/i)
    assert.ok(!/does not look like an electricity bill|send a photo of your bill/i.test(q!.reply))
    const help = await handleElectricityTurn({ state: q!.state, lang: 'en', text: 'hmm ok thanks' })
    assert.match(help!.reply, /still have your bill|Ask/i)
  })

  await check('RT-04 non-bill deflection keeps state', async () => {
    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'Explain my electricity bill' })
    const read = await handleElectricityTurn({ state: start!.state, lang: 'en', text: SPECIMEN_SYNTHETIC_280 })
    const deflect = await handleElectricityTurn({ state: read!.state, lang: 'en', text: 'Change my Aadhaar mobile number' })
    assert.match(deflect!.reply, /only help you understand your current electricity bill/i)
    assert.ok(deflect!.state && 'reading' in deflect!.state && deflect!.state.reading)
  })

  await check('Telugu base language for bill start and unclear photo copy', async () => {
    const start = await handleElectricityTurn({
      state: null,
      lang: 'te',
      text: 'నా కరెంట్ బిల్లు అర్థం చేసుకోవాలి',
    })
    assert.match(start!.reply, /[\u0C00-\u0C7F]/)
    assert.ok(!/Please send a clear photo of the bill/.test(start!.reply))
  })

  await check('OCR JSON never invents units; wrong doc flagged', () => {
    const reading = parseBillOcrJson({
      is_electricity_bill: true,
      units: null,
      total_inr: 1000,
      charges: [],
      unclear_fields: ['units'],
    })
    assert.equal(reading.units, null)
    assert.ok(reading.unclear_fields.includes('units') || reading.unclear_fields.includes('total'))
    assert.equal(parseBillOcrJson({ is_electricity_bill: false }).not_a_bill, true)
  })

  await check('connection limited form still works', async () => {
    assert.equal(isInsideTelangana({ lat: 17.44, lng: 78.39 }), true)
    assert.equal(findNearestPole({ lat: 17.44, lng: 78.39 }).available, false)
    assert.equal(parseLoadKw('2 kW'), 2)
    assert.equal(parseConnectionType('home'), 'home')
    assert.ok(suggestLoadFromAppliances('fan fridge TV'))

    const start = await handleElectricityTurn({ state: null, lang: 'en', text: 'New electricity connection' })
    const withLoc = await handleElectricityTurn({
      state: start!.state,
      lang: 'en',
      text: 'home',
      location: { lat: 17.4435, lng: 78.391, label: 'Madhapur' },
    })
    const withLoad = await handleElectricityTurn({ state: withLoc!.state, lang: 'en', text: '2 kW' })
    const result = await handleElectricityTurn({ state: withLoad!.state, lang: 'en', text: 'Correct' })
    assert.match(result!.reply, /do not have pole data|not invent/i)
  })

  await check('buildFirstBillReply uses printed amounts only', () => {
    const reading = parseBillTextFallback(SPECIMEN_SYNTHETIC_280)!
    const reply = buildFirstBillReply({ reading, history: [], lang: 'en' })
    assert.match(reply, /1773/)
    assert.match(reply, /280/)
    assert.match(reply, /1636/)
    assert.ok(!/Each charge in plain words/i.test(reply))
  })

  await check('charge question helper', () => {
    const reading = parseBillTextFallback(SPECIMEN_SYNTHETIC_280)!
    const ans = answerChargeQuestion('What is fixed charge?', reading, 'en', true)
    assert.ok(ans)
    assert.match(ans!, /fixed|load/i)
  })

  await check('corrections API keeps sibling fields', () => {
    const base = parseBillTextFallback(SPECIMEN_SYNTHETIC_280)!
    const next = applyBillCorrection(base, 'units', '1263')
    assert.equal(next.units, 1263)
    assert.equal(next.total_inr, base.total_inr)
    assert.equal(next.charges.length, base.charges.length)
  })

  await check('usage sentence with one month', () => {
    assert.match(
      usageChangeSentence([{ period: 'Sep', units: 1, total_inr: 1, service_no: '1' }], 'en'),
      /Only one bill/i,
    )
    assert.match(estimateSentence(null, 'en', [{ period: 'Sep', units: 1, total_inr: 1, service_no: '1' }]), /at least 3|I have 1/i)
  })

  await check('unknown charge refuses invention', () => {
    const unknown = explainAllCharges([{ label: 'XYZ Special Levy', amount_inr: 10, clear: true }], 'en', 182)
    assert.match(unknown, /not sure|electricity office/i)
  })

  console.log(`\n${passed} checks passed`)
}

main()
