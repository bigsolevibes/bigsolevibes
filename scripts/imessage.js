// imessage.js — send an iMessage from this Mac via the Messages app.
// Usage from other scripts: const { sendIMessage } = require('./imessage')
// Needs: Messages signed into iMessage on this Mac, and a one-time macOS
// "allow to control Messages" (Automation) approval. Built 2026-12-11 for
// resale sale alerts (kept out of the BSV Telegram chat on purpose).
const { execFile } = require('child_process')

const SCRIPT = `
on run argv
  set target to item 1 of argv
  set msg to item 2 of argv
  tell application "Messages"
    try
      set svc to 1st account whose service type = iMessage
      send msg to participant target of svc
    on error
      set svc to 1st service whose service type = iMessage
      send msg to buddy target of svc
    end try
  end tell
end run`

function sendIMessage(to, text) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', SCRIPT, to, text], { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`osascript failed: ${stderr || err.message}`))
      resolve(stdout.trim())
    })
  })
}

module.exports = { sendIMessage }
