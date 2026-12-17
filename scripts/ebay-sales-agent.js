// ebay-sales-agent.js — the "someone has to sell this stuff" agent (built 2026-12-17).
//
// READ-ONLY. Looks at every Posted row in the BSV Resale Listings sheet and the
// matching live eBay listing, then says plainly what to do with each one:
//   HOLD        — fresh, or priced right and getting attention
//   OVERPRICED  — asking well above what similar listings ask → suggest a price
//   OFFER       — has watchers and has sat → send watchers a discount offer
//   MARKDOWN    — sitting with no interest → small price drop
//   RELIST      — sitting a long time with no interest → end + relist fresh
// Never suggests anything below break-even (or below the Offer Floor for offers).
// It changes nothing on eBay or in the sheet. Actions happen only after
// Big D says go (see ebay-sales-apply, not built yet — v1 is report-only).
//
// Usage:  node scripts/ebay-sales-agent.js            — report to console + log
//         node scripts/ebay-sales-agent.js --notify   — also iMessage the summary
require('dotenv').config()
const fs   = require('fs')
const path = require('path')
const { getValidAccessToken } = require('./ebay-auth')
const { connect, readAllRows } = require('./resale-sheets-client')

const ROOT        = path.join(__dirname, '..')
const LOG_FILE    = path.join(ROOT, 'logs', 'ebay-sales-agent.log')
const REPORT_FILE = path.join(ROOT, 'logs', 'ebay-sales-agent-report.json')
const ALERTS_FILE = path.join(ROOT, 'config', 'resale-alerts.json')
const PRICE_FILE  = path.join(ROOT, 'logs', 'ebay-sales-agent-prices.json')  // { listingId: { price, changedAt } }
const COOLDOWN_DAYS = 14   // after a price change, give it this long before suggesting another
const NOTIFY      = process.argv.includes("--notify")
const SELLER      = 'bigsolevibes'

// Tunables (days / ratios). Kept simple on purpose; adjust as real sales come in.
const FRESH_DAYS     = 14    // younger than this → hold unless badly overpriced
const STALE_DAYS     = 30    // older than this with no sale → act
const RELIST_DAYS    = 60    // older than this, no watchers → relist
const OVER_RATIO     = 1.15  // ask > 115% of comp median → overpriced
const MIN_COMPS      = 3
const OFFER_DISCOUNT = 0.10  // watcher offer ~10% off
const MARKDOWN       = 0.10  // markdown ~10%
// Fixed costs per sale (see process doc "Pricing and break-even").
const FIXED = { shoes: 11.55, clothing: 6.5 }
const FEE_KEEP = 0.85

function log(m) { console.log(m); try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${m}\n`) } catch {} }
const num = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : null }
const to99 = n => Math.max(0.99, Math.round(n) - 0.01)  // 37.4 → 36.99, 37.6 → 37.99
const median = a => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

function itemKind(row) {
  const text = `${row['Size']} ${row['eBay Title']} ${row['Category']}`.toLowerCase()
  const letter = /\b(XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL)\b/i
  return letter.test((row['Size'] || '').replace(/'s/gi, '')) && !/(shoe|sneaker|boot|loafer|oxford|sandal|trainer|clog)/.test(text) ? 'clothing' : 'shoes'
}
const breakEven = (cost, kind) => (cost + FIXED[kind]) / FEE_KEEP
const listingId = url => (String(url || '').match(/itm\/(\d+)/) || [])[1] || null

// ── eBay: app token (Browse API) ─────────────────────────────────────────────
async function appToken() {
  const id = process.env.EBAY_PROD_APP_ID, secret = process.env.EBAY_PROD_CERT_ID
  const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64') },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' }),
  })
  const d = await r.json()
  if (!d.access_token) throw new Error('app token failed: ' + JSON.stringify(d).slice(0, 200))
  return d.access_token
}

// ── eBay: our active listings (Trading API, watchers + start time) ──────────
async function tradingCall(token, call, body) {
  const r = await fetch('https://api.ebay.com/ws/api.dll', {
    method: 'POST',
    headers: { 'X-EBAY-API-CALL-NAME': call, 'X-EBAY-API-SITEID': '0', 'X-EBAY-API-COMPATIBILITY-LEVEL': '1193', 'X-EBAY-API-IAF-TOKEN': token, 'Content-Type': 'text/xml' },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">${body}</${call}Request>`,
  })
  return r.text()
}
const tag = (xml, t) => (xml.match(new RegExp(`<${t}[^>]*>([^<]*)</${t}>`)) || [])[1]

async function activeListings(token) {
  const xml = await tradingCall(token, 'GetMyeBaySelling', '<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>1</PageNumber></Pagination></ActiveList><DetailLevel>ReturnAll</DetailLevel>')
  if (tag(xml, 'Ack') === 'Failure') throw new Error('GetMyeBaySelling: ' + (tag(xml, 'LongMessage') || xml.slice(0, 300)))
  const out = {}
  for (const it of xml.split('<Item>').slice(1)) {
    const id = tag(it, 'ItemID'); if (!id) continue
    out[id] = { watchers: num(tag(it, 'WatchCount')) || 0, start: tag(it, 'StartTime'), price: num(tag(it, 'CurrentPrice')) }
  }
  return out
}
async function views(token, id) {
  const xml = await tradingCall(token, 'GetItem', `<ItemID>${id}</ItemID><IncludeWatchCount>true</IncludeWatchCount>`)
  return num(tag(xml, 'HitCount'))
}

// ── eBay: which listings can get "offer to watchers" ────────────────────────
async function offerEligible(token) {
  try {
    const r = await fetch('https://api.ebay.com/sell/negotiation/v1/find_eligible_items?limit=200', { headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' } })
    if (r.status === 204) return new Set()
    const d = await r.json()
    return new Set((d.eligibleItems || []).map(e => e.listingId))
  } catch (e) { log(`  (offer-eligibility check failed: ${e.message})`); return null }
}

// ── Market comps: what similar USED listings are asking (Browse API) ─────────
function sizeToken(row) {
  const sz = String(row['Size'] || '').replace(/'s\b/gi, '')
  return (sz.match(/\b(\d{1,2}(?:\.5)?)\b/) || [])[1] || (sz.match(/\b(XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL)\b/i) || [])[1] || ''
}
function compQuery(row) {
  const title = row['eBay Title'] || row['Item']
  const brand = row['Brand'] || ''
  const size = sizeToken(row)
  const brandWords = new Set(brand.toLowerCase().split(/\s+/))
  const stop = /^(men'?s|women'?s|size|pre-owned|used|shoes?|sneakers?|shirt|the|and|with|us|eu|uk|new|york|originals|skate)$/i
  const words = title.replace(/[^\w\s'-]/g, ' ').split(/\s+/)
    .filter(w => w && !stop.test(w) && !/^\d+$/.test(w) && !/^[A-Z]{1,3}\d{3,5}(-\d{3})?$/.test(w) && !brandWords.has(w.toLowerCase()) && w.toUpperCase() !== size.toUpperCase())
  const key = (row['Comp Keyword'] || words[0] || '').toLowerCase()
  return { q: `${brand} ${words.slice(0, 3).join(' ')}`.trim(), key, size }
}
// A comp only counts if its title has the same size, and isn't kids/women's unless ours is.
function compMatches(t, row, size, kind, key) {
  const title = ` ${t.toLowerCase().replace(/[^a-z0-9.]+/g, ' ')} `
  if (key && !t.toLowerCase().includes(key)) return false
  // Model variants price very differently (e.g. Samba Classic vs Samba OG): match them exactly.
  const ourTitle = ` ${String(row['eBay Title'] || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `
  for (const v of ['og', 'classic', 'xlg', 'adv', 'easyon', 'flyease']) {
    const re = new RegExp(` ${v} `)
    if (re.test(ourTitle) !== re.test(title)) return false
  }
  const ours = `${row['Size']} ${row['eBay Title']}`.toLowerCase()
  if (/\b(kids?|youth|gs|toddler|boys|girls|infant|ps|td)\b/.test(title)) return false
  if (!/women/.test(ours) && /\bwomen|\bwmns|\bwomens/.test(title)) return false
  if (!size) return true
  const s = size.toLowerCase()
  if (kind === 'shoes') return new RegExp(`(size|sz|us|m|men s|mens)? ${s.replace('.', '\\.')} `).test(title) && !new RegExp(` ${s.replace('.', '\\.')}\\.5 `).test(title)
  const map = { s: 'small', m: 'medium', l: 'large', xl: 'xl|xlarge|extra large', xxl: 'xxl|2xl' }
  return new RegExp(` (${s}|${map[s] || s}) `).test(title)
}
async function comps(appTok, row, ownId, kind) {
  const { q, size, key } = compQuery(row)
  const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(q + (size && kind === 'shoes' ? ' ' + size : ''))}&filter=${encodeURIComponent('conditions:{USED},buyingOptions:{FIXED_PRICE},deliveryCountry:US')}&limit=100`
  const r = await fetch(url, { headers: { Authorization: `Bearer ${appTok}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' } })
  const d = await r.json()
  const hits = (d.itemSummaries || [])
    .filter(s => !String(s.itemId).includes(ownId || 'x') && s.seller?.username !== SELLER && compMatches(s.title || '', row, size, kind, key))
    .map(s => ({ t: s.title, total: (num(s.price?.value) || 0) + (num(s.shippingOptions?.[0]?.shippingCost?.value) || 0) }))
    .filter(h => h.total > 0)
  const totals = hits.map(h => h.total)
  return { q, key, size, n: totals.length, median: totals.length ? median(totals) : null, low: totals.length ? Math.min(...totals) : null,
           sample: hits.sort((a, b) => a.total - b.total).slice(0, 5).map(h => `$${h.total.toFixed(0)} ${h.t.slice(0, 60)}`) }
}

// ── Decide ──────────────────────────────────────────────────────────────────
const upTo99 = n => Math.ceil(n + 0.01) - 0.01   // never round below a floor: 50 → 50.99
function decide(x) {
  const be = x.breakEven, floor = Math.max(x.floor || 0, be)
  if (x.comp.n >= MIN_COMPS && x.price < x.comp.median * 0.8) return { action: 'UNDERPRICED', why: `similar used listings ask around $${x.comp.median.toFixed(0)}; we're at $${x.price} — don't discount this one; check condition vs. those before raising` }
  const over = x.comp.n >= MIN_COMPS && x.price > x.comp.median * OVER_RATIO
  const target = over ? Math.max(to99(x.comp.median), to99(be)) : null
  if (over && target < x.price - 0.5) return { action: 'OVERPRICED', price: target, why: `similar used listings are asking around $${x.comp.median.toFixed(0)} with shipping; we're at $${x.price}` }
  if (x.days < FRESH_DAYS) return { action: 'HOLD', why: `only up ${x.days} days` }
  if (x.sinceChange !== null && x.sinceChange < COOLDOWN_DAYS) return { action: 'HOLD', why: `repriced ${x.sinceChange} days ago — give the new price time` }
  if (x.days >= STALE_DAYS && x.watchers > 0 && x.offerEligible !== false) {
    const p = Math.max(to99(x.price * (1 - OFFER_DISCOUNT)), upTo99(floor))
    if (p < x.price - 0.5) return { action: 'OFFER', price: p, why: `${x.watchers} watching, up ${x.days} days, no sale — send the watchers an offer` }
  }
  if (x.days >= RELIST_DAYS && x.watchers === 0) return { action: 'RELIST', why: `up ${x.days} days with nobody watching — a fresh listing gets back in front of search` }
  if (x.days >= STALE_DAYS) {
    const p = Math.max(to99(x.price * (1 - MARKDOWN)), upTo99(be))
    if (p < x.price - 0.5) return { action: 'MARKDOWN', price: p, why: `up ${x.days} days, ${x.watchers ? x.watchers + ' watching' : 'no watchers'}` }
    return { action: 'HOLD', why: `already near break-even ($${be.toFixed(0)}) — don't cut further; consider relisting or crosslisting` }
  }
  return { action: 'HOLD', why: `up ${x.days} days, ${x.watchers} watching — give it time` }
}

async function main() {
  log('── Sales agent run ──')
  const rows = (await readAllRows(await connect())).filter(r => r['Status'] === 'Posted')
  const userTok = await getValidAccessToken('prod')
  const appTok = await appToken()
  const active = await activeListings(userTok)
  const eligible = await offerEligible(userTok)
  const results = []
  let prices = {}; try { prices = JSON.parse(fs.readFileSync(PRICE_FILE, 'utf8')) } catch {}
  for (const row of rows) {
    const id = listingId(row['eBay Listing URL'])
    const live = active[id]
    if (!live) { log(`  ${row['Item']}: not in active listings (ended?) — skipping`); continue }
    const kind = itemKind(row), cost = num(row['Cost']) || 0
    const x = {
      item: row['Item'], title: row['eBay Title'], listingId: id, kind, cost,
      price: live.price ?? num(row['Suggested Price']), floor: num(row['Offer Floor']),
      breakEven: breakEven(cost, kind),
      days: live.start ? Math.floor((Date.now() - Date.parse(live.start)) / 86400000) : null,
      watchers: live.watchers,
      offerEligible: eligible ? eligible.has(id) : null,
      comp: await comps(appTok, row, id, kind).catch(e => ({ q: '', n: 0, median: null, error: e.message })),
    }
    const rec0 = prices[id]
    if (!rec0 || rec0.price !== x.price) prices[id] = { price: x.price, changedAt: rec0 ? new Date().toISOString() : (live.start || new Date().toISOString()) }
    x.sinceChange = Math.floor((Date.now() - Date.parse(prices[id].changedAt)) / 86400000)
    x.rec = decide(x)
    results.push(x)
    if (process.argv.includes('--debug')) (x.comp.sample || []).forEach(l => log('      comp ' + l))
    log(`  ${x.item}: $${x.price} | ${x.days}d | ${x.watchers} watching | comps ${x.comp.n} (median ${x.comp.median?.toFixed(2) ?? '-'}, q="${x.comp.q}" key ${x.comp.key} size ${x.comp.size}) | BE $${x.breakEven.toFixed(2)} → ${x.rec.action}${x.rec.price ? ' $' + x.rec.price : ''} — ${x.rec.why}`)
  }
  fs.writeFileSync(PRICE_FILE, JSON.stringify(prices, null, 2))
  fs.writeFileSync(REPORT_FILE, JSON.stringify({ at: new Date().toISOString(), results }, null, 2))

  const act = results.filter(r => !['HOLD'].includes(r.rec.action))
  const lines = act.map(r => `• ${r.item}: ${r.rec.action}${r.rec.price ? ' → $' + r.rec.price : ''} (${r.rec.why})`)
  const msg = act.length
    ? `🏷️ BSV sales check: ${act.length} of ${results.length} listings need a move\n${lines.join('\n')}\nReply in Claude with "go" to apply.`
    : `🏷️ BSV sales check: all ${results.length} listings look fine — holding.`
  log(msg)
  if (NOTIFY) {
    const to = process.env.RESALE_ALERT_TO || (JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')).to)
    await require('./imessage').sendIMessage(to, msg).then(() => log('  texted')).catch(e => log('  text failed: ' + e.message))
  }
}
main().catch(e => { log('ERR ' + e.message); process.exitCode = 1 })
