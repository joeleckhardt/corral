import os from "node:os"
import path from "node:path"

function dir(override: string, name: string, fallback: string): string {
  const explicit = process.env[override]
  if (explicit && path.isAbsolute(explicit)) return explicit
  const value = process.env[name]
  return path.join(value && path.isAbsolute(value) ? value : path.join(os.homedir(), fallback), "corral")
}

/** `CORRAL_CONFIG_DIR` and `CORRAL_STATE_DIR` are set by the plugin for the shell wrapper, which must not trust the session's XDG variables. */
export const configDir = () => dir("CORRAL_CONFIG_DIR", "XDG_CONFIG_HOME", ".config")
export const stateDir = () => dir("CORRAL_STATE_DIR", "XDG_STATE_HOME", ".local/state")

export const POLICY_NAME = "network.json"
