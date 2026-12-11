require('dotenv').config()
const fs   = require('fs')
const path = require('path')
const { getValidAccessToken } = require('./ebay-auth')
const { connect, readAllRows, updateRowFields } = require('./resale-sheets-client')

// ─────────────────────────────────────────────────────────────────────────────
// ebay-sync-orders.js — detect eBay sales and fill in the resale sheet.
//
// For each paid, non-cancelled prod order in the last N days:
//   1. Match its line item to a sheet row by SKU (bsv-resale-<slug>-<rowIndex>,
//      same scheme as ebay-list-publish*.js), falling back to the legacy item
//      ID in the row's eBay Listing URL.
//   2. Pull the real money numbers from the Finances API:
//        - eBay Fees      = SALE transaction totalFeeAmount
//        - Shipping Label = SHIPPING_LABEL debits minus credits (voids)
//   3. Write Status=Sold, Sale Price, eBay Fees, Shipping Label, Packaging,
//      Actual Profit — only into cells that are blank (never overwrites
//      numbers Big D typed in by hand), except Status.
//
// Sale Price = the item subtotal the buyer paid for the item (no tax), which
// is how the sheet has always recorded it (Vans: $50).
// Actual Profit = Sale Price − Cost − Fees − Label − Packaging.
//
// Needs the prod token to include sell.fulfillment.readonly + sell.finances
// (added to ebay-auth.js 2026-12-11; requires one re-auth).
//
// Usage:
//   node scripts/ebay-sync-orders.js --dry-run     — report only (run_diagnostic default)
//   node scripts/ebay-sync-orders.js               — report + write to sheet
//   ebay-sync-orders-live.js                       — write mode, for run_diagnostic
// Options: --days 30 (lookback, default 30)
// Built 2026-12-11.
// ─────────────────────────────────────────────────────────────────────────────

const args     = process.argv.slice(2)
const FORCE_WRITE = process.env.BSV_SYNC_ORDERS_WRITE === '1'
const DRY_RUN  = args.includes('--dry-run') && !FORCE_WRITE
const daysIdx  = args.indexOf('--days')
const DAYS     = daysIdx !== -1 ? Number(args[daysIdx + 1]) : 30

const API   = 'https://api.ebay.com'
const APIZ  = 'https://apiz.ebay.com' // Finances API lives on apiz
const PACKAGING = { shoes: 2.75, clothing: null } // clothing: no poly mailers costed yet

const ROOT     = path.join(__dirname, '..')
const LOG_FILE = path.join(ROOT, 'logs', 'ebay-sync-orders.log')

function log(msg) {
  console.log(msg)
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`)
  } catch {}
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
}

function num(v) {
  if (v === undefined || v === null || v === '') return null
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''))
  return Number.isFinite(n) ? n : null
}

const money = n => (n === null ? '' : n.toFixed(2))

// Same rule as the publish scripts' detectItemKind, simplified: a letter size
// with no shoe words = clothing.
function itemKind(row) {
  const size = row['Size'] || ''
  const text = `${row['Size']} ${row['eBay Title']} ${row['Category']}`.toLowerCase()
  const shoeWords = /(shoe|sneaker|boot|loafer|oxford|sandal|trainer|slip-on|clog)/
  const letter = /\b(XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL)\b/i
  return letter.test(size.replace(/'s/gi, '')) && !shoeWords.test(text) ? 'clothing' : 'shoes'
}

async function ebayGet(token, base, p) {
  const res = await fetch(`${base}${p}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      'Accept-Language': 'en-US',
    },
  })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  if (!res.ok) {
    const hint = res.status === 403 || res.status === 401
      ? ' — token is probably missing sell.fulfillment / sell.finances scope; re-auth prod (see docs/resale-ebay-process.md §7)'
      : ''
    throw new Error(`GET ${p} → HTTP ${res.status} ${JSON.stringify(data).slice(0, 300)}${hint}`)
  }
  return data
}

async function getOrders(token) {
  const since = new Date(Date.now() - DAYS * 86400000).toISOString()
  const orders = []
  let url = `/sell/fulfillment/v1/order?filter=${encodeURIComponent(`creationdate:[${since}..]`)}&limit=50`
  while (url) {
    const d = await ebayGet(token, API, url)
    orders.push(...(d.orders || []))
    url = d.next ? d.next.replace(API, '') : null
  }
  return orders
}

async function getMoney(token, orderId) {
  const d = await ebayGet(token, APIZ, `/sell/finances/v1/transaction?filter=${encodeURIComponent(`orderId:{${orderId}}`)}&limit=200`)
  const txns = d.transactions || []
  let fees = null
  let label = 0
  let labelCount = 0
  let labelCredits = 0
  for (const t of txns) {
    if (t.transactionType === 'SALE') {
      const f = num(t.totalFeeAmount?.value)
      if (f !== null) fees = (fees || 0) + f
    } else if (t.transactionType === 'SHIPPING_LABEL') {
      const a = num(t.amount?.value) || 0
      if (t.bookingEntry === 'CREDIT') { label -= a; labelCredits++ } else { label += a; labelCount++ }
    }
  }
  return { fees, label: labelCount ? label : null, labelCount, labelCredits, txnCount: txns.length }
}

function rowForOrder(rows, li) {
  const bySku = rows.findIndex((r, i) => r['Item'] && `bsv-resale-${slugify(r['Item'])}-${i}` === li.sku)
  if (bySku !== -1) return bySku
  if (li.legacyItemId) {
    return rows.findIndex(r => (r['eBay Listing URL'] || '').includes(`/itm/${li.legacyItemId}`))
  }
  return -1
}

async function main() {
  log(`\n=== ebay-sync-orders ${DRY_RUN ? '(DRY RUN — no sheet writes)' : '(WRITE)'} · last ${DAYS} days ===`)
  const token = await getValidAccessToken('prod')
  const sheetCtx = await connect()
  const rows = await readAllRows(sheetCtx)

  const hdr = await sheetCtx.sheets.spreadsheets.values.get({ spreadsheetId: sheetCtx.spreadsheetId, range: 'Sheet1!A1:Z1' })
  const headers = (hdr.data.values || [])[0] || []
  const WANT = ['Status', 'Sale Price', 'eBay Fees', 'Shipping Label', 'Packaging', 'Actual Profit']
  const missingCols = WANT.filter(h => !headers.includes(h))
  if (missingCols.length) log(`WARNING: sheet has no column(s) ${missingCols.join(', ')} — those values will only be printed. Headers: ${headers.join(' | ')}`)

  const orders = await getOrders(token)
  log(`Found ${orders.length} order(s).`)

  for (const o of orders) {
    const cancelled = o.cancelStatus?.cancelState && o.cancelStatus.cancelState !== 'NONE_REQUESTED'
    if (cancelled) { log(`- ${o.orderId}: cancel state ${o.cancelStatus.cancelState} — skipped`); continue }
    if (o.orderPaymentStatus !== 'PAID') { log(`- ${o.orderId}: payment ${o.orderPaymentStatus} — skipped`); continue }

    const m = await getMoney(token, o.orderId)

    for (const li of o.lineItems || []) {
      const i = rowForOrder(rows, li)
      const label = `${o.orderId} "${li.title}" (sku ${li.sku || 'none'})`
      if (i === -1) { log(`- ${label}: no matching sheet row — check SKU / listing URL`); continue }
      const row = rows[i]
      const kind = itemKind(row)

      const salePrice = num(li.lineItemCost?.value) ?? num(o.pricingSummary?.priceSubtotal?.value)
      const cost      = num(row['Cost'])
      const packaging = num(row['Packaging']) ?? PACKAGING[kind]
      const fees      = num(row['eBay Fees']) ?? m.fees
      const ship      = num(row['Shipping Label']) ?? m.label

      const notes = []
      if (m.fees === null) notes.push('fees not posted yet')
      if (m.label === null) notes.push('no label bought yet')
      if (m.labelCount > 1 && m.labelCredits < m.labelCount - 1) notes.push(`${m.labelCount} labels, ${m.labelCredits} void credit(s) — a voided label refund may still be pending, label total may be high`)
      if (cost === null) notes.push('Cost blank')
      if (packaging === null) notes.push(`no packaging cost for ${kind}`)

      const parts = [salePrice, cost, fees, ship, packaging]
      const profit = parts.every(v => v !== null) ? salePrice - cost - fees - ship - packaging : null

      const updates = {}
      if (row['Status'] !== 'Sold') updates['Status'] = 'Sold'
      const fill = (col, val) => { if (!row[col] && val !== null && val !== undefined) updates[col] = money(val) }
      fill('Sale Price', salePrice)
      fill('eBay Fees', m.fees)
      fill('Shipping Label', m.label)
      fill('Packaging', packaging)
      fill('Actual Profit', profit)
      for (const c of missingCols) delete updates[c]

      log(`- Row ${i + 2} ${row['Item']} [${kind}] ← ${label} · ${o.creationDate?.slice(0, 10)} · fulfillment ${o.orderFulfillmentStatus}`)
      log(`    sale ${money(salePrice)} · cost ${money(cost)} · fees ${money(fees)} · label ${money(ship)} · packaging ${money(packaging)} → profit ${profit === null ? '?' : money(profit)}`)
      log(`    eBay says: fees ${money(m.fees)} · label ${money(m.label)} (${m.labelCount} label txn, ${m.labelCredits} credit) · ${m.txnCount} finance txn(s)`)
      if (notes.length) log(`    note: ${notes.join('; ')}`)

      if (!Object.keys(updates).length) { log('    sheet already up to date'); continue }
      log(`    ${DRY_RUN ? 'would write' : 'writing'}: ${JSON.stringify(updates)}`)
      if (!DRY_RUN) await updateRowFields(sheetCtx, i, updates)
    }
  }
  log('Done.')
}

main().catch(err => { log(`FATAL: ${err.message}`); process.exit(1) })
