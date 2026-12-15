import { vi, describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const { testDir } = vi.hoisted(() => {
  const fsModule = require('fs') as typeof import('fs')
  const osModule = require('os') as typeof import('os')
  const pathModule = require('path') as typeof import('path')
  return {
    testDir: fsModule.mkdtempSync(pathModule.join(osModule.tmpdir(), 'whatsapp-mcp-pkg-test-')),
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: () => testDir,
  },
}))

import {
  initializeDatabase,
  closeAllDatabases,
  chatOps,
  messageOps,
  contactOps,
  reactionOps,
  settingOps,
} from './database'

interface BuildPlatformConfig {
  files?: string[]
}

interface PackageJsonWithBuild {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  build: {
    files?: string[]
    mac?: BuildPlatformConfig
    linux?: BuildPlatformConfig
    win?: BuildPlatformConfig
  }
}

interface MockFileStat {
  isDirectory: () => boolean
  isFile: () => boolean
  moduleFullFilePath?: string
}

interface AppBuilderFileMatcher {
  patterns: string[]
  createFilter: () => (file: string, stat: MockFileStat) => boolean
}

interface FileMatcherModule {
  getNodeModuleFileMatcher: (
    appDir: string,
    destination: string,
    macroExpander: (pattern: string) => string,
    platformSpecificBuildOptions: BuildPlatformConfig,
    packager: { config: PackageJsonWithBuild['build']; debugLogger: { isEnabled: boolean } }
  ) => AppBuilderFileMatcher
}

interface MacroExpanderModule {
  expandMacro: (
    pattern: string,
    arch: string | null,
    appInfo: { name: string; productName: string; version: string },
    extra?: Record<string, string>
  ) => string
}

interface BetterSqlite3BindingModule {
  getPrebuildPath: () => string | null
}

const requireFromHere = createRequire(import.meta.url)
const repoRoot = path.resolve(__dirname, '..')
const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
) as PackageJsonWithBuild

const { getNodeModuleFileMatcher } = requireFromHere(
  'app-builder-lib/out/fileMatcher'
) as FileMatcherModule
const { expandMacro } = requireFromHere(
  'app-builder-lib/out/util/macroExpander'
) as MacroExpanderModule

const PREBUILD_FILES = [
  'darwin-arm64.node',
  'darwin-x64.node',
  'linux-arm64.node',
  'linux-x64.node',
  'linuxmusl-arm64.node',
  'linuxmusl-x64.node',
  'win32-arm64.node',
  'win32-x64.node',
] as const

function createPlatformNodeModuleFilter(
  osKey: 'mac' | 'linux' | 'win',
  arch: 'arm64' | 'x64'
) {
  const platformConfig = pkg.build[osKey]
  if (!platformConfig) {
    throw new Error(`Missing build.${osKey} configuration in package.json`)
  }
  const macroExpander = (pattern: string) =>
    expandMacro(
      pattern,
      arch,
      { name: 'whatsapp-mcp-server', productName: 'WhatsApp MCP Server', version: '1.1.1' },
      { os: osKey, '/*': '{,/**/*}' }
    )
  const matcher = getNodeModuleFileMatcher(
    repoRoot,
    path.join(repoRoot, 'dist', 'app'),
    macroExpander,
    platformConfig,
    { config: pkg.build, debugLogger: { isEnabled: false } }
  )
  return {
    patterns: matcher.patterns,
    filter: matcher.createFilter(),
  }
}

describe('Packaging configuration for better-sqlite3 prebuilds', () => {
  afterAll(() => {
    closeAllDatabases()
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true })
    }
  })

  it('ships the expected cross-platform prebuilds in better-sqlite3@13', () => {
    const prebuildsDir = path.join(repoRoot, 'node_modules', 'better-sqlite3', 'prebuilds')
    const actualFiles = fs.readdirSync(prebuildsDir).filter((f) => f.endsWith('.node')).sort()
    expect(actualFiles).toEqual([...PREBUILD_FILES].sort())
  })

  const matrix: Array<{ osKey: 'mac' | 'linux' | 'win'; arch: 'arm64' | 'x64'; expected: string }> = [
    { osKey: 'mac', arch: 'arm64', expected: 'darwin-arm64.node' },
    { osKey: 'mac', arch: 'x64', expected: 'darwin-x64.node' },
    { osKey: 'linux', arch: 'x64', expected: 'linux-x64.node' },
    { osKey: 'linux', arch: 'arm64', expected: 'linux-arm64.node' },
    { osKey: 'win', arch: 'x64', expected: 'win32-x64.node' },
    { osKey: 'win', arch: 'arm64', expected: 'win32-arm64.node' },
  ]

  for (const { osKey, arch, expected } of matrix) {
    it(`keeps only ${expected} and excludes all foreign prebuilds for ${osKey}/${arch}`, () => {
      const { filter } = createPlatformNodeModuleFilter(osKey, arch)

      // The prebuilds directory itself must be traversed so the target binary can be copied
      const prebuildsDirRel = 'node_modules/better-sqlite3/prebuilds'
      expect(
        filter(path.join(repoRoot, prebuildsDirRel), {
          isDirectory: () => true,
          isFile: () => false,
          moduleFullFilePath: prebuildsDirRel,
        })
      ).toBe(true)

      const kept = PREBUILD_FILES.filter((file) => {
        const rel = `node_modules/better-sqlite3/prebuilds/${file}`
        return filter(path.join(repoRoot, rel), {
          isDirectory: () => false,
          isFile: () => true,
          moduleFullFilePath: rel,
        })
      })
      expect(kept).toEqual([expected])

      // Core JS files in better-sqlite3 must remain included
      for (const jsRel of [
        'node_modules/better-sqlite3/package.json',
        'node_modules/better-sqlite3/lib/index.js',
        'node_modules/better-sqlite3/lib/binding.js',
      ]) {
        expect(
          filter(path.join(repoRoot, jsRel), {
            isDirectory: () => false,
            isFile: () => true,
            moduleFullFilePath: jsRel,
          })
        ).toBe(true)
      }
    })
  }

  it('runs better-sqlite3@13 N-API prebuild cleanly with Database schema and CRUD operations', () => {
    const sqlitePkgPath = requireFromHere.resolve('better-sqlite3/package.json')
    const sqlitePkg = requireFromHere(sqlitePkgPath) as { version: string }
    expect(sqlitePkg.version.startsWith('13.')).toBe(true)

    const binding = requireFromHere(
      path.join(path.dirname(sqlitePkgPath), 'lib', 'binding.js')
    ) as BetterSqlite3BindingModule
    const prebuildPath = binding.getPrebuildPath()
    expect(prebuildPath).toBeTruthy()
    expect(prebuildPath).toContain(path.join('better-sqlite3', 'prebuilds'))

    const slug = 'pkg-smoke'
    const db = initializeDatabase(slug)
    const versionRow = db.prepare('SELECT MAX(version) as version FROM schema_version').get() as {
      version: number
    }
    expect(versionRow.version).toBe(9)

    const chatRes = chatOps.insert(slug, '15551234567@s.whatsapp.net', 'dm', undefined, 'Alice', 1)
    const chatId = Number(chatRes.lastInsertRowid)
    contactOps.insert(slug, '15551234567@s.whatsapp.net', {
      name: 'Alice',
      phoneNumber: '+15551234567',
    })
    messageOps.insert(
      slug,
      chatId,
      'msg-v13-1',
      1700000000,
      '15551234567@s.whatsapp.net',
      JSON.stringify({ text: 'hello v13' })
    )
    reactionOps.upsert(slug, {
      targetMessageId: 'msg-v13-1',
      chatId,
      reactorJid: '15551234567@s.whatsapp.net',
      emoji: '👍',
      isFromMe: false,
      timestamp: 1700000001,
    })
    settingOps.set(slug, 'smoke_key', 'ok')

    expect(messageOps.getCount(slug)).toBe(1)
    expect(reactionOps.getByTargetMessageIds(slug, ['msg-v13-1'])).toHaveLength(1)
    expect(settingOps.get(slug, 'smoke_key')).toBe('ok')

    const ftsRows = db
      .prepare("SELECT rowid FROM chats_fts WHERE chats_fts MATCH 'Ali'")
      .all() as Array<{ rowid: number }>
    expect(ftsRows.some((r) => r.rowid === chatId)).toBe(true)
  })
})
