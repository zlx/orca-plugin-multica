// Cross-platform helpers for locating and launching external CLIs.
//
// Two Windows behaviours differ from macOS/Linux and are handled here:
// - Node's `spawn` does not search PATH with PATHEXT semantics and cannot launch
//   `.cmd`/`.bat` shims directly, so candidates are resolved to a concrete file
//   here and script shims are launched through `cmd.exe /d /s /c`.
// - The PATH inherited by a plugin worker may not include user-level install
//   directories, so callers also probe well-known install locations.
import { existsSync as defaultExistsSync } from 'node:fs'
import { homedir as defaultHomedir } from 'node:os'
import { posix, win32 } from 'node:path'

export type CliSpawnPlan = {
  command: string
  args: readonly string[]
  windowsVerbatimArguments?: boolean
  windowsHide?: boolean
}

export type EnvLike = Record<string, string | undefined>

export type CliResolveOptions = {
  platform?: string
  env?: EnvLike
  existsSync?: (path: string) => boolean
  homeDir?: string
}

export function readEnv(env: EnvLike, key: string): string | undefined {
  if (typeof env[key] === 'string') return env[key]
  const lower = key.toLowerCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === lower && typeof value === 'string') return value
  }
  return undefined
}

/** Sets `key` in `env`, dropping case-insensitive duplicates (Windows env keys are case-insensitive). */
export function setEnvValue(env: EnvLike, key: string, value: string): void {
  const lower = key.toLowerCase()
  for (const name of Object.keys(env)) {
    if (name !== key && name.toLowerCase() === lower) delete env[name]
  }
  env[key] = value
}

export function pathForPlatform(platform: string): typeof win32 {
  return platform === 'win32' ? win32 : posix
}

/**
 * Normalises a user-supplied CLI path: trims whitespace, strips wrapping quotes
 * (people often paste `"C:\Program Files\...\multica.exe"` copied from Explorer),
 * and expands a leading `~` to the home directory.
 */
export function normalizeConfiguredPath(
  raw: string | undefined,
  options: { homeDir?: string; platform?: string } = {}
): string {
  if (typeof raw !== 'string') return ''
  let value = raw
  while (value.length > 0) {
    const before = value
    value = value.trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    } else if (value.startsWith('"') || value.startsWith("'")) {
      value = value.slice(1)
    } else if (value.endsWith('"') || value.endsWith("'")) {
      value = value.slice(0, -1)
    }
    if (value === before) break
  }
  value = value.trim()
  if (!value) return ''
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    const home = options.homeDir ?? defaultHomedir()
    const rest = value.slice(1).replace(/^[\\/]+/, '')
    if (!rest) return home
    return pathForPlatform(options.platform ?? process.platform).join(home, rest)
  }
  return value
}

const WINDOWS_SCRIPT_EXTENSIONS = ['.cmd', '.bat']
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

function stripWrappingQuotes(dir: string): string {
  return dir.trim().replace(/^"(.*)"$/, '$1').replace(/^"|"$/g, '').trim()
}

/**
 * Windows `where`-style lookup: probes every PATH directory, preferring native
 * executables (`.exe`, `.com`) over script shims (`.cmd`, `.bat`) even when a
 * shim appears earlier on PATH. Honours PATHEXT.
 */
export function findWindowsExecutableOnPath(
  command: string,
  options: Pick<CliResolveOptions, 'env' | 'existsSync'> = {}
): string | undefined {
  const env = options.env ?? process.env
  const exists = options.existsSync ?? defaultExistsSync
  const pathValue = readEnv(env, 'PATH') ?? ''
  const dirs = pathValue
    .split(';')
    .map(stripWrappingQuotes)
    .filter(Boolean)
  if (dirs.length === 0) return undefined

  if (/\.[a-z0-9]+$/i.test(command)) {
    for (const dir of dirs) {
      const candidate = win32.join(dir, command)
      if (exists(candidate)) return candidate
    }
    return undefined
  }

  const configuredExtensions = (readEnv(env, 'PATHEXT') ?? DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.'))
  const extensions =
    configuredExtensions.length > 0
      ? configuredExtensions
      : DEFAULT_PATHEXT.split(';').map((ext) => ext.toLowerCase())
  const nativeExtensions = extensions.filter((ext) => !WINDOWS_SCRIPT_EXTENSIONS.includes(ext))
  const scriptExtensions = extensions.filter((ext) => WINDOWS_SCRIPT_EXTENSIONS.includes(ext))

  for (const ext of nativeExtensions) {
    for (const dir of dirs) {
      const candidate = win32.join(dir, `${command}${ext}`)
      if (exists(candidate)) return candidate
    }
  }
  for (const dir of dirs) {
    const candidate = win32.join(dir, command)
    if (exists(candidate)) return candidate
  }
  for (const ext of scriptExtensions) {
    for (const dir of dirs) {
      const candidate = win32.join(dir, `${command}${ext}`)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

export function isWindowsScript(binary: string): boolean {
  return /\.(cmd|bat)\s*"?\s*$/i.test(binary.trim())
}

// cmd.exe metacharacters that must be caret-escaped before cmd parses the line.
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g

function escapeCmdCommand(binary: string): string {
  return binary.replace(CMD_META_CHARS, '^$1')
}

function escapeCmdArgument(value: string): string {
  let arg = value
  // Double backslashes that precede a double quote and escape the quote itself.
  arg = arg.replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`)
  // Double trailing backslashes so they do not escape the closing quote.
  arg = arg.replace(/(\\+)$/, '$1$1')
  arg = `"${arg}"`
  return arg.replace(CMD_META_CHARS, '^$1')
}

/**
 * Builds the concrete spawn command for a CLI binary. On Windows, `.cmd`/`.bat`
 * shims (including WSL wrappers such as `wsl multica %*`) cannot be spawned
 * directly, so they run through `cmd.exe /d /s /c` with every token escaped for
 * cmd's parser.
 */
export function planCliSpawn(
  binary: string,
  args: readonly string[],
  options: Pick<CliResolveOptions, 'platform' | 'env'> = {}
): CliSpawnPlan {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const command = binary.trim()
  if (platform !== 'win32') {
    return { command, args }
  }
  if (!isWindowsScript(command)) {
    return { command, args, windowsHide: true }
  }
  const comspec = readEnv(env, 'ComSpec') ?? readEnv(env, 'COMSPEC') ?? 'cmd.exe'
  const commandLine = [escapeCmdCommand(command), ...args.map(escapeCmdArgument)].join(' ')
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
    windowsHide: true
  }
}

/** True when cmd.exe reported that it could not find the command (EN or zh-CN output). */
export function isWindowsCommandNotFound(output: string): boolean {
  return (
    /is not recognized as an internal or external command/i.test(output) ||
    /不是内部或外部命令/.test(output)
  )
}
