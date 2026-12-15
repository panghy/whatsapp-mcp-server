import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

interface ReleaseRc {
  branches: string[]
  plugins: Array<string | [string, Record<string, unknown>]>
}

interface PackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  build?: {
    publish?: {
      releaseType?: string
    }
  }
}

const repoRoot = path.resolve(__dirname, '..')
const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
) as PackageJson
const releaseRc = JSON.parse(
  fs.readFileSync(path.join(repoRoot, '.releaserc.json'), 'utf8')
) as ReleaseRc
const releaseWorkflow = fs.readFileSync(
  path.join(repoRoot, '.github', 'workflows', 'release.yml'),
  'utf8'
)

function extractTopLevelSection(yaml: string, sectionKey: string): string {
  const lines = yaml.split(/\r?\n/)
  const startIdx = lines.findIndex((line) => line === `${sectionKey}:`)
  if (startIdx === -1) {
    throw new Error(`Section "${sectionKey}:" not found in release.yml`)
  }
  const collected: string[] = [lines[startIdx]]
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      break
    }
    collected.push(line)
  }
  return collected.join('\n')
}

function extractJobSection(yaml: string, jobName: string): string {
  const jobsBlock = extractTopLevelSection(yaml, 'jobs')
  const lines = jobsBlock.split(/\r?\n/)
  const startIdx = lines.findIndex((line) => line === `  ${jobName}:`)
  if (startIdx === -1) {
    throw new Error(`Job "${jobName}" not found under jobs: in release.yml`)
  }
  const collected: string[] = [lines[startIdx]]
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^  [A-Za-z0-9_-]+:/.test(line)) {
      break
    }
    collected.push(line)
  }
  return collected.join('\n')
}

function extractPinnedPackages(scriptText: string): Map<string, string> {
  const specs = new Map<string, string>()
  const regex = /(?:^|\s)((?:@[a-z0-9-]+\/)?[a-z0-9-]+)@(\d+\.\d+\.\d+)(?=\s|\\|$)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(scriptText)) !== null) {
    specs.set(match[1], match[2])
  }
  return specs
}

function getReleaseRcPluginNames(config: ReleaseRc): string[] {
  return config.plugins.map((entry) => (typeof entry === 'string' ? entry : entry[0]))
}

describe('Release workflow and semantic-release configuration', () => {
  it('excludes semantic-release and @semantic-release/* from package.json dependencies', () => {
    const depSections = [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.optionalDependencies,
      pkg.peerDependencies,
    ]

    for (const section of depSections) {
      if (!section) continue
      const forbidden = Object.keys(section).filter(
        (name) => name === 'semantic-release' || name.startsWith('@semantic-release/')
      )
      expect(forbidden).toEqual([])
    }
  })

  it('installs semantic-release and every .releaserc.json plugin with pinned Node-22-compatible versions ephemerally', () => {
    const job = extractJobSection(releaseWorkflow, 'semantic-release')

    expect(job).toMatch(/node-version:\s*22\b/)
    expect(job).not.toMatch(/\bnpm\s+ci\b/)
    expect(job).not.toMatch(/\bnpx\s+semantic-release\b/)
    expect(job).toContain('$RUNNER_TEMP/semantic-release')
    expect(job).toContain('/node_modules/.bin/semantic-release')

    const pinned = extractPinnedPackages(job)

    const srVersion = pinned.get('semantic-release')
    expect(srVersion, 'semantic-release must be pinned to an exact semver').toBeDefined()
    expect(Number(srVersion!.split('.')[0])).toBeLessThan(26)

    const configuredPlugins = getReleaseRcPluginNames(releaseRc)
    expect(configuredPlugins.length).toBeGreaterThan(0)

    for (const plugin of configuredPlugins) {
      const version = pinned.get(plugin)
      expect(version, `plugin ${plugin} from .releaserc.json must be pinned in release.yml`).toBeDefined()
      expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    }

    const npmPluginVersion = pinned.get('@semantic-release/npm')
    expect(npmPluginVersion).toBeDefined()
    expect(Number(npmPluginVersion!.split('.')[0])).toBeLessThan(14)

    expect(job).toContain('Published release')
    expect(job).toContain('Created tag')
    expect(job).toContain('new-release-published')
    expect(job).toContain('new-release-version')
  })

  it('preserves AGENTS.md release workflow guardrails', () => {
    const onSection = extractTopLevelSection(releaseWorkflow, 'on')
    expect(onSection).toMatch(/^\s+workflow_dispatch:/m)
    expect(onSection).not.toMatch(/^\s+push:/m)

    expect(releaseWorkflow).not.toMatch(/\bCSC_LINK\b/)
    expect(releaseWorkflow).not.toMatch(/\bCSC_KEY_PASSWORD\b/)

    expect(pkg.build?.publish?.releaseType).toBe('release')

    const npmPluginEntry = releaseRc.plugins.find(
      (entry): entry is [string, Record<string, unknown>] =>
        Array.isArray(entry) && entry[0] === '@semantic-release/npm'
    )
    expect(npmPluginEntry).toBeDefined()
    expect(npmPluginEntry?.[1]?.npmPublish).toBe(false)
  })
})
