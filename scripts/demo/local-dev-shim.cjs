// LOCAL DEMO ONLY. One AI-suite module creates a production upload directory
// (/var/www/codeclinic/uploads/chat) at import time, which fails on a laptop.
// This preload skips creating directories under that production path so the
// API can start locally. It is never used in production.
const fs = require('node:fs')
const mkdirSync = fs.mkdirSync
fs.mkdirSync = function (target, ...rest) {
  if (String(target).startsWith('/var/www/codeclinic')) return undefined
  return mkdirSync.call(this, target, ...rest)
}
