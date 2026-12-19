import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crateDir = join(root, 'rust', 'tc-sidecar')
const outDir = join(root, 'out', 'sidecar')
const isWin = process.platform === 'win32'
const exeName = isWin ? 'tc-sidecar.exe' : 'tc-sidecar'

const runTests = process.argv.includes('--test')

function findCargoBinDir() {
  const candidates = []
  if (process.env.CARGO_HOME) candidates.push(join(process.env.CARGO_HOME, 'bin'))
  candidates.push(join(homedir(), '.cargo', 'bin'))
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(dir)
  }
  if (isWin && process.env.TC_LOCAL_RUST_ROOT) {
    candidates.push(join(process.env.TC_LOCAL_RUST_ROOT, 'cargo', 'bin'))
  }
  if (isWin && existsSync('Q:\\.tools\\rust\\cargo\\bin')) {
    candidates.push('Q:\\.tools\\rust\\cargo\\bin')
  }
  const cargoExe = isWin ? 'cargo.exe' : 'cargo'
  for (const dir of candidates) {
    if (existsSync(join(dir, cargoExe))) return dir
  }
  throw new Error('Could not locate Rust `cargo` toolchain. Install rustup to build tc-sidecar.')
}

function runCargoWindows(cargoDir, env, cargoSubArgs) {
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (existsSync(vswhere)) {
    const installPath = execFileSync(vswhere, ['-latest', '-property', 'installationPath'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    const vsDevCmd = join(installPath, 'Common7', 'Tools', 'VsDevCmd.bat')
    if (existsSync(vsDevCmd)) {
      const [subcmd, ...rest] = cargoSubArgs
      const quotedRest = rest.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')
      const cmdLine = `"call "${vsDevCmd}" -arch=x64 -host_arch=x64 >nul && "${join(cargoDir, 'cargo.exe')}" ${subcmd} --manifest-path "${join(crateDir, 'Cargo.toml')}" ${quotedRest}"`
      const res = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        cwd: crateDir,
        env,
        stdio: 'inherit',
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
      if (res.status !== 0) {
        throw new Error(`tc-sidecar cargo ${cargoSubArgs[0]} failed with exit code ${res.status ?? 1}.`)
      }
      return
    }
  }
  const res = spawnSync(join(cargoDir, 'cargo.exe'), cargoSubArgs, {
    cwd: crateDir,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (res.status !== 0) {
    throw new Error(`tc-sidecar cargo ${cargoSubArgs[0]} failed with exit code ${res.status ?? 1}.`)
  }
}

const cargoDir = findCargoBinDir()
const env = {
  ...process.env,
  PATH: `${cargoDir}${delimiter}${process.env.PATH ?? ''}`,
}
if (
  isWin
  && !env.RUSTUP_HOME
  && !env.CARGO_HOME
  && cargoDir.toLowerCase().startsWith('q:\\.tools\\rust\\')
  && existsSync('Q:\\.tools\\rust\\rustup')
) {
  env.RUSTUP_HOME = 'Q:\\.tools\\rust\\rustup'
  env.CARGO_HOME = 'Q:\\.tools\\rust\\cargo'
}

if (isWin) {
  if (runTests) {
    runCargoWindows(cargoDir, env, ['test'])
    runCargoWindows(cargoDir, env, ['clippy', '--', '-D', 'warnings'])
  }
  runCargoWindows(cargoDir, env, ['build', '--release'])
} else {
  if (runTests) {
    const testRes = spawnSync(join(cargoDir, 'cargo'), ['test'], { cwd: crateDir, env, stdio: 'inherit' })
    if (testRes.status !== 0) throw new Error(`tc-sidecar cargo test failed with exit code ${testRes.status ?? 1}.`)
    const clippyRes = spawnSync(join(cargoDir, 'cargo'), ['clippy', '--', '-D', 'warnings'], { cwd: crateDir, env, stdio: 'inherit' })
    if (clippyRes.status !== 0) throw new Error(`tc-sidecar cargo clippy failed with exit code ${clippyRes.status ?? 1}.`)
  }
  const res = spawnSync(join(cargoDir, 'cargo'), ['build', '--release'], {
    cwd: crateDir,
    env,
    stdio: 'inherit',
  })
  if (res.status !== 0) {
    throw new Error(`tc-sidecar cargo build failed with exit code ${res.status ?? 1}.`)
  }
}

const builtBinary = join(crateDir, 'target', 'release', exeName)
if (!existsSync(builtBinary)) {
  throw new Error(`Expected compiled sidecar binary at ${builtBinary}.`)
}

mkdirSync(outDir, { recursive: true })
copyFileSync(builtBinary, join(outDir, exeName))
console.log(`[sidecar] Built ${join(outDir, exeName)}`)
