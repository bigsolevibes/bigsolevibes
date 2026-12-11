// Write-mode wrapper for run_diagnostic (which always appends --dry-run).
// Same convention as ebay-list-publish-live.js. Only fills blank cells in the
// resale sheet; never touches eBay listings.
process.env.BSV_SYNC_ORDERS_WRITE = '1'
require('./ebay-sync-orders')
