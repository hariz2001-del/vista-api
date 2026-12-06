import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { prisma } from '../src/db.ts'
import { env } from '../src/env.ts'
import { authed, makeApp, makeBusiness } from './helpers.ts'

let app: FastifyInstance
beforeAll(async () => { app = await makeApp() })
afterAll(async () => { await app.close(); await prisma.$disconnect() })

async function setup() {
  const business = await makeBusiness(app)
  const headers = authed(business.ownerToken)
  const key = (await app.inject({ method: 'POST', url: '/rms/agent/keys', headers, payload: { label: 'Operations' } })).json().key as string
  for (const [id, role] of [['111', 'OWNER'], ['222', 'VIEWER']]) {
    await app.inject({ method: 'POST', url: '/rms/agent/users', headers, payload: { telegramUserId: id, name: role, role } })
  }
  const agent = (user = '111') => ({ authorization: `Bearer ${key}`, 'x-telegram-user': user })
  return { business, headers, agent }
}

it('records confirmed historical payroll once, guards reviewed amounts and links the payment-day closing', async () => {
  const { business, headers, agent } = await setup()
  const rms = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'POST', url, headers, payload }); expect(r.statusCode, r.body).toBe(200); return r.json()
  }
  const workType = await rms('/rms/team/work-types', { name: 'Regular', rateSenPerHour: 700 })
  const staff = await rms('/rms/team/staff', { name: 'Aina', defaultWorkTypeId: workType.workType.id })
  await rms('/rms/team/attendance', { staffId: staff.staff.id, startAt: '2026-10-30T17:00:00+08:00', endAt: '2026-10-30T22:00:00+08:00' })
  const post = (url: string, payload: object, user = '111') => app.inject({ method: 'POST', url, payload, headers: agent(user) })
  const approval = { staffId: staff.staff.id, start: '2026-10-26', end: '2026-11-01', expectedTotalSen: 3500 }
  expect((await post('/agent/team/payroll/approve', approval, '222')).statusCode).toBe(403)
  expect((await post('/agent/team/payroll/approve', { ...approval, expectedTotalSen: 9999 })).statusCode).toBe(409)
  const approved = await post('/agent/team/payroll/approve', approval)
  expect(approved.statusCode, approved.body).toBe(200)
  const id = approved.json().payslipId
  const payment = { paidOn: '2026-11-02', expectedTotalSen: 3500, confirmedAlreadyPaid: true }
  expect((await post(`/agent/team/payslips/${id}/pay`, { paidOn: payment.paidOn })).statusCode).toBe(400)
  expect((await post(`/agent/team/payslips/${id}/pay`, { ...payment, expectedTotalSen: 9999 })).statusCode).toBe(409)
  const other = await setup()
  expect((await app.inject({ method: 'POST', url: `/agent/team/payslips/${id}/pay`, headers: other.agent(), payload: payment })).statusCode).toBe(404)
  const paid = await post(`/agent/team/payslips/${id}/pay`, payment)
  expect(paid.statusCode, paid.body).toBe(200)
  expect((await post(`/agent/team/payslips/${id}/pay`, payment)).json()).toMatchObject({ replayed: true, expenseId: paid.json().expenseId })
  expect((await post(`/agent/team/payslips/${id}/pay`, { ...payment, paidOn: '2026-11-03' })).statusCode).toBe(409)
  const expenses = await prisma.expense.findMany({ where: { businessId: business.businessId } })
  expect(expenses).toHaveLength(1)
  expect(expenses[0]).toMatchObject({ category: 'WAGES', businessDate: new Date('2026-11-02'), amountSen: 3500 })
  const preview = await post('/agent/closing/preview', { businessDate: '2026-11-02', salesSen: 0, expensesSen: 3500, closingBankSen: 10000 })
  expect(preview.statusCode, preview.body).toBe(200)
  const closing = await post('/agent/closing/confirm', { confirmationId: preview.json().confirmationId })
  expect(closing.statusCode, closing.body).toBe(200)
  const detail = closing.json().closing.detail
  expect(detail).toMatchObject({ actualExpensesSen: 3500, remainingExpensesSen: 0, missingReceiptExpenseIds: [] })
  expect(detail.expenses[0].payslip).toMatchObject({ id, periodStart: '2026-10-26', periodEnd: '2026-11-01', paidOn: '2026-11-02', staff: { name: 'Aina' } })
  expect(detail.flags).not.toContain('AWAITING_RECEIPTS')
  expect(await prisma.ledgerEntry.count({ where: { businessId: business.businessId, category: 'OPERATING_EXPENSE' } })).toBe(1)

  // Paid at 2am on 2/11, i.e. on the 1/11 trading evening: move the wages entry, never the payslip.
  const path = `/agent/team/payslips/${id}/wage-date`
  const fix = { businessDate: '2026-11-01', expectedTotalSen: 3500, reason: 'Paid 02:20, before the 1/11 closing' }
  expect((await post(path, { businessDate: fix.businessDate, expectedTotalSen: 3500 })).statusCode).toBe(400)
  expect((await post(path, { ...fix, expectedTotalSen: 9999 })).statusCode).toBe(409)
  expect((await post(path, fix, '222')).statusCode).toBe(403)
  expect((await post(path, { ...fix, businessDate: '2026-10-31' })).statusCode).toBe(409)
  const moved = await post(path, fix)
  expect(moved.statusCode, moved.body).toBe(200)
  expect(moved.json()).toMatchObject({ changed: true, from: '2026-11-02', businessDate: '2026-11-01', paidOn: '2026-11-02' })
  expect((await post(path, fix)).json()).toMatchObject({ changed: false })
  expect(await prisma.expense.findFirstOrThrow({ where: { businessId: business.businessId } })).toMatchObject({ businessDate: new Date('2026-11-01'), amountSen: 3500 })
  expect(await prisma.ledgerEntry.findFirstOrThrow({ where: { businessId: business.businessId, category: 'OPERATING_EXPENSE' } })).toMatchObject({ businessDate: new Date('2026-11-01'), amountSen: 3500 })
  expect(await prisma.payslip.findUniqueOrThrow({ where: { id } })).toMatchObject({ paidOn: new Date('2026-11-02'), status: 'PAID' })
  // The 2/11 closing no longer counts the wages; a 1/11 closing would, with the payslip as its record.
  const after = (await app.inject({ method: 'GET', url: '/agent/closing/status?date=2026-11-02', headers: agent() })).json().closings[0]
  expect(after.detail).toMatchObject({ actualExpensesSen: 0, remainingExpensesSen: 3500 })
  const p1 = await post('/agent/closing/preview', { businessDate: '2026-11-01', salesSen: 0, expensesSen: 3500, closingBankSen: 10000 })
  const c1 = (await post('/agent/closing/confirm', { confirmationId: p1.json().confirmationId })).json().closing.detail
  expect(c1).toMatchObject({ actualExpensesSen: 3500, missingReceiptExpenseIds: [] })
})

it('moves wages marked paid days late back to the day the money left, never before the period ends', async () => {
  const { business, headers, agent } = await setup()
  const rms = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'POST', url, headers, payload }); expect(r.statusCode, r.body).toBe(200); return r.json()
  }
  const workType = await rms('/rms/team/work-types', { name: 'Regular', rateSenPerHour: 700 })
  const staff = await rms('/rms/team/staff', { name: 'Sofea', defaultWorkTypeId: workType.workType.id })
  await rms('/rms/team/attendance', { staffId: staff.staff.id, startAt: '2026-10-30T17:00:00+08:00', endAt: '2026-10-30T22:00:00+08:00' })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: agent() })
  const id = (await post('/agent/team/payroll/approve', { staffId: staff.staff.id, start: '2026-10-26', end: '2026-11-01', expectedTotalSen: 3500 })).json().payslipId
  // Transferred on the 1/11 trading day, but only marked paid in Vista on 9/11.
  expect((await post(`/agent/team/payslips/${id}/pay`, { paidOn: '2026-11-09', expectedTotalSen: 3500, confirmedAlreadyPaid: true })).statusCode).toBe(200)
  const path = `/agent/team/payslips/${id}/wage-date`
  const fix = { businessDate: '2026-11-01', expectedTotalSen: 3500, reason: 'Transferred 1/11, marked paid 9/11' }
  expect((await post(path, { ...fix, businessDate: '2026-10-31' })).statusCode).toBe(409)
  expect((await post(path, { ...fix, businessDate: '2026-11-10' })).statusCode).toBe(409)
  const moved = await post(path, fix)
  expect(moved.statusCode, moved.body).toBe(200)
  expect(moved.json()).toMatchObject({ changed: true, from: '2026-11-09', businessDate: '2026-11-01', paidOn: '2026-11-09' })
  expect(await prisma.payslip.findUniqueOrThrow({ where: { id } })).toMatchObject({ paidOn: new Date('2026-11-09'), status: 'PAID' })
  expect(await prisma.expense.findFirstOrThrow({ where: { businessId: business.businessId } })).toMatchObject({ businessDate: new Date('2026-11-01') })
  const p = await post('/agent/closing/preview', { businessDate: '2026-11-01', salesSen: 0, expensesSen: 3500, closingBankSen: 10000 })
  const detail = (await post('/agent/closing/confirm', { confirmationId: p.json().confirmationId })).json().closing.detail
  expect(detail).toMatchObject({ actualExpensesSen: 3500, missingReceiptExpenseIds: [] })
  expect(detail.flags).not.toContain('AWAITING_RECEIPTS')
})

it('shares roster rules with RMS, attributes Hermes, and refuses viewers and other businesses', async () => {
  const { business, agent } = await setup()
  const created = await app.inject({ method: 'POST', url: '/agent/team/weeks', headers: agent(), payload: { weekStart: '2026-10-12', fromTemplate: false } })
  expect(created.statusCode, created.body).toBe(200)
  const id = created.json().week.id
  const detail = await app.inject({ method: 'GET', url: `/agent/team/weeks/${id}`, headers: agent('222') })
  expect(detail.statusCode, detail.body).toBe(200)
  expect(detail.json().week.weekStart).toBe('2026-10-12')
  const denied = await app.inject({ method: 'POST', url: '/agent/team/weeks', headers: agent('222'), payload: { weekStart: '2026-10-19', fromTemplate: false } })
  expect(denied.statusCode).toBe(403)
  const other = await setup()
  expect((await app.inject({ method: 'GET', url: `/agent/team/weeks/${id}`, headers: other.agent() })).statusCode).toBe(404)
  const audit = await prisma.teamAuditEntry.findFirst({ where: { businessId: business.businessId, entityId: id } })
  expect(audit?.actorLabel).toContain('via Hermes')
  expect((await app.inject({ method: 'GET', url: '/agent/team/staff', headers: agent('222') })).statusCode).toBe(403)
})

it('produces PDF and PNG attachments from the live roster and stock data', async () => {
  const { agent } = await setup()
  const created = await app.inject({ method: 'POST', url: '/agent/team/weeks', headers: agent(), payload: { weekStart: '2026-10-12', fromTemplate: false } })
  const id = created.json().week.id
  for (const format of ['pdf', 'png']) {
    const response = await app.inject({ method: 'GET', url: `/agent/reports?kind=roster&id=${id}&format=${format}`, headers: agent() })
    expect(response.statusCode, response.body).toBe(200)
    const bytes = Buffer.from(response.json().contentBase64, 'base64')
    if (format === 'pdf') expect(bytes.subarray(0, 4).toString()).toBe('%PDF')
    else expect((await sharp(bytes).metadata()).format).toBe('png')
  }
  expect((await app.inject({ method: 'GET', url: '/agent/reports?kind=stock-checklist', headers: agent() })).statusCode).toBe(200)
})

it('preserves the original while cropping a receipt, retains edited readings, and serves linked photos privately', async () => {
  const { agent, headers } = await setup()
  const original = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#668844' } }).composite([{ input: Buffer.from('<svg width="200" height="300"><rect width="100%" height="100%" fill="white"/><text x="20" y="100" font-size="24">TEST RECEIPT</text></svg>'), left: 100, top: 100 }]).jpeg().toBuffer()
  const uploaded = await app.inject({ method: 'POST', url: '/agent/receipts', headers: agent(), payload: { imageBase64: original.toString('base64') } })
  const id = uploaded.json().receipt.id
  const scan = await app.inject({ method: 'POST', url: `/agent/receipts/${id}/scan`, headers: agent(), payload: { corners: [{ x: 0.25, y: 0.2 }, { x: 0.75, y: 0.2 }, { x: 0.75, y: 0.8 }, { x: 0.25, y: 0.8 }] } })
  expect(scan.statusCode, scan.body).toBe(200)
  const cached = await prisma.receiptImage.findUniqueOrThrow({ where: { receiptId: id } })
  expect(Buffer.from(cached.bytes)).toEqual(original)
  const meta = await sharp(Buffer.from(cached.scanBytes!)).metadata()
  expect(meta.width).toBeLessThan(220)
  expect(meta.height).toBeLessThan(320)
  const reading = await app.inject({ method: 'PATCH', url: `/agent/receipts/${id}/extraction`, headers: agent(), payload: { vendor: 'Test', receiptDate: '2026-10-12', totalSen: 100, extracted: { lines: [{ name: 'Tea', amount_rm: 1 }], tax_rm: 0 }, reviewFlags: ['The receipt uses a single apostrophe after 8; preserve the printed measurement instead of guessing.'] } })
  expect(reading.statusCode, reading.body).toBe(200)
  await app.inject({ method: 'PATCH', url: `/agent/receipts/${id}/extraction`, headers: agent(), payload: { extracted: { lines: [{ name: 'Edited tea', amount_rm: 1 }] } } })
  const read = (await app.inject({ method: 'GET', url: `/agent/receipts/${id}`, headers: agent() })).json().receipt
  expect(read.extracted).toMatchObject({ lines: [{ name: 'Edited tea' }], tax_rm: 0 })
  const entries = [{ businessDate: '2026-10-12', amountSen: 100, category: 'RAW_MATERIALS', paidBy: 'STALL_FUNDS', brandId: null, foodSplitPct: 100, description: 'Receipt test' }]
  const preview = (await app.inject({ method: 'POST', url: `/agent/receipts/${id}/preview`, headers: agent(), payload: { entries } })).json()
  const post = await app.inject({ method: 'POST', url: `/agent/receipts/${id}/post`, headers: agent(), payload: { entries, previewToken: preview.previewToken } })
  expect(post.statusCode, post.body).toBe(200)
  const expenseId = post.json().expenseIds[0]
  const picture = await app.inject({ method: 'GET', url: `/rms/expenses/${expenseId}/receipt`, headers })
  expect(picture.statusCode, picture.body).toBe(200)
  expect(picture.json().hasScan).toBe(true)
  expect(picture.headers['cache-control']).toBe('private, no-store')
  const other = await setup()
  expect((await app.inject({ method: 'GET', url: `/rms/expenses/${expenseId}/receipt`, headers: other.headers })).statusCode).toBe(404)
})

it('retries a failed Drive upload, stores original and scan before clearing the cache, and confines moves to Finances', async () => {
  const { business, agent } = await setup()
  const previous = { ...env }
  Object.assign(env, { GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', GOOGLE_REFRESH_TOKEN: 'test', DRIVE_FINANCES_FOLDER_ID: 'finances-root', DRIVE_BUSINESS_ID: business.businessId })
  const files = new Map<string, any>([
    ['finances-root', { id: 'finances-root', name: 'Finances', mimeType: 'application/vnd.google-apps.folder', capabilities: { canAddChildren: true } }],
    ['outside-file', { id: 'outside-file', name: 'Private elsewhere', mimeType: 'text/plain', parents: ['outside-root'] }],
    ['outside-root', { id: 'outside-root', name: 'Elsewhere', mimeType: 'application/vnd.google-apps.folder' }],
  ])
  let failUpload = true
  let failScan = false
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input), method = init.method ?? 'GET'
    const json = (data: object, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'mock-drive-token', expires_in: 3600 })
    const id = url.pathname.split('/files/')[1]
    if (url.pathname.startsWith('/upload/')) {
      if (failUpload) return json({ error: { message: 'Test upload interruption' } }, 503)
      const body = Buffer.from(init.body as Uint8Array)
      const text = body.toString(), start = text.indexOf('\r\n\r\n') + 4
      const metadata = JSON.parse(text.slice(start, text.indexOf('\r\n--', start)))
      if (failScan && metadata.appProperties?.vistaVariant === 'scan') return json({ error: { message: 'Test scan interruption' } }, 503)
      const file = { id: `drive-file-${files.size}`, ...metadata, webViewLink: `https://drive.google.com/file/d/drive-file-${files.size}/view` }
      files.set(file.id, file)
      return json(file)
    }
    if (id && method === 'GET') return json(files.get(id) ?? {}, files.has(id) ? 200 : 404)
    if (method === 'POST') {
      const file = { id: `drive-folder-${files.size}`, ...JSON.parse(init.body as string) }
      files.set(file.id, file)
      return json(file)
    }
    if (method === 'GET') {
      const q = url.searchParams.get('q') ?? ''
      const parent = q.match(/^'([^']+)' in parents/)?.[1], name = q.match(/name = '([^']+)'/)?.[1]
      return json({ files: [...files.values()].filter((file) => file.parents?.includes(parent) && (!name || file.name === name)) })
    }
    throw new Error(`Unexpected mocked Drive request ${method} ${url.pathname}`)
  }))
  try {
    const bytes = await sharp({ create: { width: 200, height: 300, channels: 3, background: 'white' } }).jpeg().toBuffer()
    const uploaded = await app.inject({ method: 'POST', url: '/agent/receipts', headers: agent(), payload: { imageBase64: bytes.toString('base64') } })
    expect(uploaded.json().drive).toBe('pending')
    const id = uploaded.json().receipt.id
    const scanned = await app.inject({ method: 'POST', url: `/agent/receipts/${id}/scan`, headers: agent(), payload: {} })
    expect(scanned.json().driveError).toContain('Test upload interruption')
    expect((await prisma.receiptImage.findUniqueOrThrow({ where: { receiptId: id } })).scanBytes).toBeTruthy()
    failUpload = false
    failScan = true
    const interrupted = await app.inject({ method: 'POST', url: '/agent/drive/sync', headers: agent(), payload: { receiptId: id } })
    expect(interrupted.json().results[0].error).toContain('Test scan interruption')
    expect((await prisma.receiptDocument.findUniqueOrThrow({ where: { id } })).driveFileId).toBeTruthy()
    expect((await app.inject({ method: 'GET', url: '/agent/drive/status', headers: agent() })).json().pendingReceipts).toBe(1)
    failScan = false
    const sync = await app.inject({ method: 'POST', url: '/agent/drive/sync', headers: agent(), payload: {} })
    expect(sync.statusCode, sync.body).toBe(200)
    expect(sync.json().results[0].stored).toBe(true)
    const receipt = await prisma.receiptDocument.findUniqueOrThrow({ where: { id } })
    expect(receipt.driveFileId).toBeTruthy()
    expect(receipt.scanDriveFileId).toBeTruthy()
    expect(await prisma.receiptImage.findUnique({ where: { receiptId: id } })).toBeNull()
    const refused = await app.inject({ method: 'PATCH', url: '/agent/drive/files/outside-file', headers: agent(), payload: { name: 'Moved' } })
    expect(refused.statusCode).toBe(502)
    expect(refused.json().message).toContain('outside')
    expect(files.get('outside-file').name).toBe('Private elsewhere')
    expect((await app.inject({ method: 'POST', url: '/agent/drive/folders', headers: agent('222'), payload: { name: 'Not allowed' } })).statusCode).toBe(403)
    const other = await setup()
    expect((await app.inject({ method: 'GET', url: '/agent/drive/status', headers: other.agent() })).statusCode).toBe(403)
  } finally {
    Object.assign(env, previous)
    vi.unstubAllGlobals()
  }
})
