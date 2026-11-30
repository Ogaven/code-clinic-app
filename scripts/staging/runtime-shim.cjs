// STAGING ONLY (preloaded via NODE_OPTIONS). One AI-suite module creates the
// production upload directory /var/www/codeclinic/uploads/chat at import time.
// Staging services cannot see production paths (systemd InaccessiblePaths), so
// skip creating anything under that prefix instead of crashing at startup.
const fs = require('node:fs')
const mkdirSync = fs.mkdirSync
fs.mkdirSync = function (target, ...rest) {
  if (String(target).startsWith('/var/www/codeclinic')) return undefined
  return mkdirSync.call(this, target, ...rest)
}
