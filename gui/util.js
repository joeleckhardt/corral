"use strict"

/**
 * A single host a request can name: a hostname of plain labels (no `*`) or an IP address.
 * @param {string} host
 * @returns {boolean}
 */
function isConcreteHost(host) {
  const bare = host.replace(/^\[(.*)\]$/, "$1")
  if (bare.includes(":")) return /^[0-9a-f:.]+$/i.test(bare) && bare.split(":").length > 2
  return bare.length <= 253 && bare.split(".").every((label) => label.length <= 63 && /^[a-z0-9_-]+$/i.test(label))
}

/**
 * @param {string} p
 * @returns {string}
 */
function basename(p) {
  const parts = p.split("/").filter(Boolean)
  return parts.length ? parts[parts.length - 1] : p
}

/**
 * @param {string | undefined} command
 * @param {string[] | undefined} args
 * @returns {string}
 */
function formatCommand(command, args) {
  if (!command) return ""
  if (!args || !args.length) return command
  const rest = args[0] === command ? args.slice(1) : args
  return rest.length ? `${command} ${rest.join(" ")}` : command
}

module.exports = { isConcreteHost, basename, formatCommand }
