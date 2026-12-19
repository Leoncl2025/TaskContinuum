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

function findCargoBinDir() {
  const candidates = []
  if (process.env.CARGO_HOME) candidates.push(join(process.env.CARGO_HOME, 'bin'))
  candidates.push(join(homedir(), '.cargo', 'bin'))
  if (isWin) candidates.push('Q:\\.tools\\rust\\cargo\\bin')
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(dir)
  }
  const cargoExe = isWin ? 'cargo.exe' : 'cargo'
  for (const dir of candidates) {
    if (existsSync(join(dir, cargoExe))) return dir
  }
  throw new Error('Could not locate Rust `cargo` toolchain. Install rustup to build tc-sidecar.')
}

function buildWindowsWithVsDevCmd(cargoDir, env) {
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (existsSync(vswhere)) {
    const installPath = execFileSync(vswhere, ['-latest', '-property', 'installationPath'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    const vsDevCmd = join(installPath, 'Common7', 'Tools', 'VsDevCmd.bat')
    if (existsSync(vsDevCmd)) {
      const cmdLine = `"call "${vsDevCmd}" -arch=x64 -host_arch=x64 >nul && "${join(cargoDir, 'cargo.exe')}" build --release --manifest-path "${join(crateDir, 'Cargo.toml')}""`
      const res = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        cwd: crateDir,
        env,
        stdio: 'inherit',
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
      if (res.status !== 0) {
        throw new Error(`tc-sidecar cargo build failed with exit code ${res.status ?? 1}.`)
      }
      return
    }
  }
  const res = spawnSync(join(cargoDir, 'cargo.exe'), ['build', '--release'], {
    cwd: crateDir,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (res.status !== 0) {
    throw new Error(`tc-sidecar cargo build failed with exit code ${res.status ?? 1}.`)
  }
}

const cargoDir = findCargoBinDir()
const env = {
  ...process.env,
  PATH: `${cargoDir}${delimiter}${process.env.PATH ?? ''}`,
}
if (isWin && !env.RUSTUP_HOME && existsSync('Q:\\.tools\\rust\\rustup')) {
  env.RUSTUP_HOME = 'Q:\\.tools\\rust\\rustup'
  env.CARGO_HOME = 'Q:\\.tools\\rust\\cargo'
}

if (isWin) {
  buildWindowsWithVsDevCmd(cargoDir, env)
} else {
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
