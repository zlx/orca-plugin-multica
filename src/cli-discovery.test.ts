// Unit tests for cross-platform CLI discovery and Windows spawn planning.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findWindowsExecutableOnPath,
  isWindowsCommandNotFound,
  isWindowsScript,
  normalizeConfiguredPath,
  planCliSpawn
} from './cli-discovery.ts'
import { defaultCliRunner, resolveMulticaBinary } from './multica-client.ts'
import { resolveOrcaBinary } from './orca-cli.ts'

const WIN_HOME = 'C:\\Users\\acme'
const WIN_LOCAL_APPDATA = 'C:\\Users\\acme\\AppData\\Local'
const WIN_APP_DATA = 'C:\\Users\\acme\\AppData\\Roaming'
const WIN_PATH = 'C:\\Windows\\System32;C:\\Windows'

function winEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    USERPROFILE: WIN_HOME,
    LOCALAPPDATA: WIN_LOCAL_APPDATA,
    APPDATA: WIN_APP_DATA,
    ProgramFiles: 'C:\\Program Files',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: WIN_PATH,
    ...overrides
  }
}

/** Windows-style fake filesystem: paths compare case-insensitively. */
function windowsFs(...paths: string[]): (path: string) => boolean {
  const present = new Set(paths.map((path) => path.toLowerCase()))
  return (candidate) => present.has(candidate.toLowerCase())
}

function exactFs(...paths: string[]): (path: string) => boolean {
  const present = new Set(paths)
  return (candidate) => present.has(candidate)
}

test('normalizeConfiguredPath trims, strips wrapping quotes, and expands ~', () => {
  assert.equal(
    normalizeConfiguredPath('  "C:\\Users\\acme\\.multica\\bin\\multica.exe"  '),
    'C:\\Users\\acme\\.multica\\bin\\multica.exe'
  )
  assert.equal(normalizeConfiguredPath("'/opt/multica'"), '/opt/multica')
  assert.equal(normalizeConfiguredPath('""'), '')
  assert.equal(normalizeConfiguredPath('   '), '')
  assert.equal(normalizeConfiguredPath(undefined), '')
  // Unbalanced quote pasted by hand.
  assert.equal(normalizeConfiguredPath('"C:\\Tools\\multica.exe'), 'C:\\Tools\\multica.exe')
  assert.equal(
    normalizeConfiguredPath('~/.local/bin/multica', { homeDir: '/home/acme', platform: 'linux' }),
    '/home/acme/.local/bin/multica'
  )
  assert.equal(
    normalizeConfiguredPath('~\\.multica\\bin\\multica.exe', {
      homeDir: WIN_HOME,
      platform: 'win32'
    }),
    'C:\\Users\\acme\\.multica\\bin\\multica.exe'
  )
})

test('resolveMulticaBinary honours a configured path and strips quotes on every platform', () => {
  const win = { platform: 'win32', env: winEnv(), existsSync: windowsFs(), homeDir: WIN_HOME }
  assert.equal(
    resolveMulticaBinary('"C:\\Tools\\multica\\multica.exe"', win),
    'C:\\Tools\\multica\\multica.exe'
  )
  const mac = { platform: 'darwin', env: {}, existsSync: exactFs(), homeDir: '/Users/acme' }
  assert.equal(resolveMulticaBinary(' "/usr/local/bin/multica" ', mac), '/usr/local/bin/multica')
})

test('resolveMulticaBinary on win32 finds %USERPROFILE%\\.multica\\bin\\multica.exe', () => {
  const exe = 'C:\\Users\\acme\\.multica\\bin\\multica.exe'
  const resolved = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv(),
    existsSync: windowsFs(exe),
    homeDir: WIN_HOME
  })
  assert.equal(resolved, exe)
})

test('resolveMulticaBinary on win32 prefers a real exe over an earlier PATH .cmd WSL wrapper', () => {
  const exe = 'C:\\Users\\acme\\.multica\\bin\\multica.exe'
  const wrapper = 'C:\\Users\\acme\\.multica-cli\\multica.cmd'
  const resolved = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv({ PATH: `C:\\Users\\acme\\.multica-cli;${WIN_PATH}` }),
    existsSync: windowsFs(exe, wrapper),
    homeDir: WIN_HOME
  })
  assert.equal(resolved, exe)
})

test('resolveMulticaBinary on win32 falls back to a .cmd wrapper when no exe exists', () => {
  const wrapper = 'C:\\Users\\acme\\.multica-cli\\multica.cmd'
  const fromPath = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv({ PATH: `C:\\Users\\acme\\.multica-cli;${WIN_PATH}` }),
    existsSync: windowsFs(wrapper),
    homeDir: WIN_HOME
  })
  assert.equal(fromPath, wrapper)

  // Even when the wrapper directory is missing from PATH, it is a known install location.
  const fromKnownDir = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv(),
    existsSync: windowsFs(wrapper),
    homeDir: WIN_HOME
  })
  assert.equal(fromKnownDir, wrapper)
})

test('resolveMulticaBinary on win32 prefers a later PATH .exe over an earlier PATH .cmd', () => {
  const resolved = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv({ PATH: 'C:\\shims;C:\\tools;C:\\Windows\\System32' }),
    existsSync: windowsFs('C:\\shims\\multica.cmd', 'C:\\tools\\multica.exe'),
    homeDir: WIN_HOME
  })
  assert.equal(resolved, 'C:\\tools\\multica.exe')
})

test('resolveMulticaBinary on win32 honours PATHEXT and quoted PATH entries', () => {
  const onlyPs1 = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv({ PATH: 'C:\\tools', PATHEXT: '.CMD;.EXE' }),
    existsSync: windowsFs('C:\\tools\\multica.ps1'),
    homeDir: WIN_HOME
  })
  assert.equal(onlyPs1, 'multica')

  const quotedPath = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv({ PATH: '"C:\\Program Files\\Multica";C:\\Windows' }),
    existsSync: windowsFs('C:\\Program Files\\Multica\\multica.exe'),
    homeDir: WIN_HOME
  })
  assert.equal(quotedPath, 'C:\\Program Files\\Multica\\multica.exe')
})

test('resolveMulticaBinary on win32 never picks the Multica Desktop GUI exe', () => {
  const gui = 'C:\\Users\\acme\\AppData\\Local\\Programs\\@multicadesktop\\Multica.exe'
  const onlyGui = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv(),
    existsSync: windowsFs(gui),
    homeDir: WIN_HOME
  })
  assert.equal(onlyGui, 'multica')

  const bundledCli =
    'C:\\Users\\acme\\AppData\\Local\\Programs\\@multicadesktop\\resources\\app.asar.unpacked\\resources\\bin\\multica.exe'
  const withBundle = resolveMulticaBinary(undefined, {
    platform: 'win32',
    env: winEnv(),
    existsSync: windowsFs(gui, bundledCli),
    homeDir: WIN_HOME
  })
  assert.equal(withBundle, bundledCli)
})

test('resolveMulticaBinary on win32 probes LOCALAPPDATA CLI install dirs and bare configured names', () => {
  const localInstall = 'C:\\Users\\acme\\AppData\\Local\\Programs\\Multica\\bin\\multica.exe'
  assert.equal(
    resolveMulticaBinary(undefined, {
      platform: 'win32',
      env: winEnv(),
      existsSync: windowsFs(localInstall),
      homeDir: WIN_HOME
    }),
    localInstall
  )

  const onPath = 'C:\\tools\\multica.exe'
  assert.equal(
    resolveMulticaBinary('multica', {
      platform: 'win32',
      env: winEnv({ PATH: 'C:\\tools' }),
      existsSync: windowsFs(onPath),
      homeDir: WIN_HOME
    }),
    onPath
  )

  assert.equal(
    resolveMulticaBinary('C:\\Users\\acme\\.multica\\bin', {
      platform: 'win32',
      env: winEnv(),
      existsSync: windowsFs('C:\\Users\\acme\\.multica\\bin\\multica.exe'),
      homeDir: WIN_HOME
    }),
    'C:\\Users\\acme\\.multica\\bin\\multica.exe'
  )
})

test('resolveMulticaBinary keeps macOS/Linux auto-detection unchanged', () => {
  // macOS app bundle wins over Homebrew when both exist.
  const macBoth = resolveMulticaBinary(undefined, {
    platform: 'darwin',
    env: {},
    existsSync: exactFs(
      '/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica',
      '/opt/homebrew/bin/multica'
    ),
    homeDir: '/Users/acme'
  })
  assert.equal(macBoth, '/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica')

  const macHomebrew = resolveMulticaBinary(undefined, {
    platform: 'darwin',
    env: {},
    existsSync: exactFs('/opt/homebrew/bin/multica'),
    homeDir: '/Users/acme'
  })
  assert.equal(macHomebrew, '/opt/homebrew/bin/multica')

  const linuxLocal = resolveMulticaBinary(undefined, {
    platform: 'linux',
    env: {},
    existsSync: exactFs('/home/acme/.local/bin/multica'),
    homeDir: '/home/acme'
  })
  assert.equal(linuxLocal, '/home/acme/.local/bin/multica')

  const linuxNone = resolveMulticaBinary(undefined, {
    platform: 'linux',
    env: {},
    existsSync: exactFs(),
    homeDir: '/home/acme'
  })
  assert.equal(linuxNone, 'multica')
})

test('findWindowsExecutableOnPath resolves commands with PATHEXT semantics', () => {
  assert.equal(
    findWindowsExecutableOnPath('multica', {
      env: winEnv({ PATH: 'C:\\a;C:\\b' }),
      existsSync: windowsFs('C:\\a\\multica.cmd', 'C:\\b\\multica.exe')
    }),
    'C:\\b\\multica.exe'
  )
  assert.equal(
    findWindowsExecutableOnPath('multica', {
      env: winEnv({ PATH: 'C:\\a' }),
      existsSync: windowsFs('C:\\a\\multica.cmd')
    }),
    'C:\\a\\multica.cmd'
  )
  assert.equal(
    findWindowsExecutableOnPath('multica', { env: winEnv(), existsSync: windowsFs() }),
    undefined
  )
})

test('planCliSpawn keeps POSIX spawns identical and routes Windows .cmd shims through cmd.exe', () => {
  const posixPlan = planCliSpawn('/usr/local/bin/multica', ['issue', 'list'], {
    platform: 'linux',
    env: {}
  })
  assert.deepEqual(posixPlan, { command: '/usr/local/bin/multica', args: ['issue', 'list'] })

  const exePlan = planCliSpawn('C:\\Users\\acme\\.multica\\bin\\multica.exe', ['workspace', 'list'], {
    platform: 'win32',
    env: winEnv()
  })
  assert.equal(exePlan.command, 'C:\\Users\\acme\\.multica\\bin\\multica.exe')
  assert.deepEqual(exePlan.args, ['workspace', 'list'])
  assert.equal(exePlan.windowsVerbatimArguments, undefined)
  assert.equal(exePlan.windowsHide, true)

  const cmdPlan = planCliSpawn(
    'C:\\Users\\acme\\.multica-cli\\multica.cmd',
    ['issue', 'search', 'hello world', 'a&b', '100%'],
    { platform: 'win32', env: winEnv() }
  )
  assert.equal(cmdPlan.command, 'C:\\Windows\\System32\\cmd.exe')
  assert.equal(cmdPlan.windowsVerbatimArguments, true)
  assert.equal(cmdPlan.windowsHide, true)
  assert.equal(cmdPlan.args.length, 4)
  assert.deepEqual(cmdPlan.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(
    cmdPlan.args[3],
    '"C:\\Users\\acme\\.multica-cli\\multica.cmd ^"issue^" ^"search^" ^"hello^ world^" ^"a^&b^" ^"100^%^""'
  )

  // Without an explicit ComSpec, fall back to cmd.exe on PATH.
  const fallbackComspec = planCliSpawn('C:\\tools\\multica.bat', ['--version'], {
    platform: 'win32',
    env: { PATH: 'C:\\Windows' }
  })
  assert.equal(fallbackComspec.command, 'cmd.exe')
})

test('isWindowsScript and isWindowsCommandNotFound recognise Windows wrappers and errors', () => {
  assert.equal(isWindowsScript('C:\\a\\multica.cmd'), true)
  assert.equal(isWindowsScript('C:\\a\\multica.BAT'), true)
  assert.equal(isWindowsScript('C:\\a\\multica.exe'), false)
  assert.equal(isWindowsScript('/usr/local/bin/multica'), false)

  assert.equal(
    isWindowsCommandNotFound("'multica' is not recognized as an internal or external command,\r\noperable program or batch file."),
    true
  )
  assert.equal(
    isWindowsCommandNotFound("'multica' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。"),
    true
  )
  assert.equal(isWindowsCommandNotFound('multica: command failed'), false)
})

test('resolveOrcaBinary finds the Windows install, preferring the exe launcher over orca.cmd', () => {
  const binDir = 'C:\\Users\\acme\\AppData\\Local\\Programs\\Orca\\resources\\bin'
  const exe = `${binDir}\\orca.exe`
  const cmd = `${binDir}\\orca.cmd`

  assert.equal(
    resolveOrcaBinary({
      platform: 'win32',
      env: winEnv(),
      existsSync: windowsFs(exe, cmd),
      homeDir: WIN_HOME
    }),
    exe
  )
  assert.equal(
    resolveOrcaBinary({
      platform: 'win32',
      env: winEnv(),
      existsSync: windowsFs(cmd),
      homeDir: WIN_HOME
    }),
    cmd
  )
  // PATH lookup when installed elsewhere.
  const onPath = 'C:\\Tools\\orca\\orca.cmd'
  assert.equal(
    resolveOrcaBinary({
      platform: 'win32',
      env: winEnv({ PATH: 'C:\\Tools\\orca' }),
      existsSync: windowsFs(onPath),
      homeDir: WIN_HOME
    }),
    onPath
  )
  // ORCA_CLI_COMMAND wins and is normalised.
  assert.equal(
    resolveOrcaBinary({
      platform: 'win32',
      env: winEnv({ ORCA_CLI_COMMAND: '"C:\\Tools\\orca.exe"' }),
      existsSync: windowsFs(),
      homeDir: WIN_HOME
    }),
    'C:\\Tools\\orca.exe'
  )
  // Nothing found falls back to the bare command.
  assert.equal(
    resolveOrcaBinary({
      platform: 'win32',
      env: winEnv(),
      existsSync: windowsFs(),
      homeDir: WIN_HOME
    }),
    'orca'
  )
})

test('resolveOrcaBinary keeps macOS behaviour unchanged', () => {
  const appPath = '/Applications/Orca.app/Contents/Resources/bin/orca'
  assert.equal(
    resolveOrcaBinary({
      platform: 'darwin',
      env: {},
      existsSync: exactFs(appPath),
      homeDir: '/Users/acme'
    }),
    appPath
  )
  assert.equal(
    resolveOrcaBinary({ platform: 'darwin', env: {}, existsSync: exactFs(), homeDir: '/Users/acme' }),
    'orca'
  )
})

test('defaultCliRunner runs a Windows .cmd shim through cmd.exe with arguments intact', async () => {
  if (process.platform !== 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'multica-cli-test-'))
  try {
    const script = join(dir, 'fake multica.cmd')
    writeFileSync(
      script,
      [
        '@echo off',
        'setlocal EnableDelayedExpansion',
        'set "a1=%~1"',
        'set "a2=%~2"',
        'set "a3=%~3"',
        'set "a4=%~4"',
        'echo [!a1!]',
        'echo [!a2!]',
        'echo [!a3!]',
        'echo [!a4!]'
      ].join('\r\n')
    )
    const result = await defaultCliRunner(script, ['issue', 'hello world', 'a&b', '100%'])
    assert.equal(result.code, 0)
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      '[issue]',
      '[hello world]',
      '[a&b]',
      '[100%]'
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
