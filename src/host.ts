/** A single host a request can name: a hostname of plain labels (no `*`) or an IP address. Free of node imports so the GUI can use it. */
export function isConcreteHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, "$1")
  if (bare.includes(":")) return /^[0-9a-f:.]+$/i.test(bare) && bare.split(":").length > 2
  return bare.length <= 253 && bare.split(".").every((label) => label.length <= 63 && /^[a-z0-9_-]+$/i.test(label))
}
