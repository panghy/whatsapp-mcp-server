import { vi, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

// Create a unique temp directory - hoisted so the electron mock can see it.
const testDir = vi.hoisted(() => {
  const p = require('path')
  const os = require('os')
  return p.join(os.tmpdir(), 'mcp-test-' + Date.now() + '-' + Math.random().toString(36).slice(2))
})

// Track the actual OS-assigned port for test requests.
let testPort = 0

vi.mock('electron', () => ({
  app: { getPath: () => testDir }
}))

// Mock Baileys' `downloadMediaMessage` for the /media + get_message_media tests.
const mockDownloadMediaMessage = vi.fn(async () => Buffer.from('mock-media-bytes'))
vi.mock('@whiskeysockets/baileys', () => ({
  proto: {},
  downloadMediaMessage: mockDownloadMediaMessage
}))

// Imports happen after the mock is registered above.
import Settings from 'electron-settings'
import { initializeDatabase, closeAllDatabases, chatOps, messageOps, contactOps, settingOps, reactionOps, getDatabase } from './database'
import { addAccount, setMcpEnabled, accountDir } from './accounts'
import { setManager, listManagers } from './whatsapp-manager'
import {
  startMcpServer,
  stopMcpServer,
  isMcpServerRunning,
  getMcpPort,
  setMcpPort,
  refreshAccount,
  setMaxInlineToolBytesForTesting,
  resolveMedia,
  normalizeAttachmentPath,
  inferSendMediaType,
  isValidMessageId,
  deriveExtension
} from './mcp-server'
import { chatHistoryOutputShape, reactToMessageOutputShape } from './structured-message'
import { pathToFileURL } from 'url'
import { z } from 'zod'

const DEFAULT = 'default'

async function startTestServer(): Promise<void> {
  // Observe the real server so clients use the port chosen by the OS.
  const createServer = vi.spyOn(http, 'createServer')
  try {
    await startMcpServer(0)
    testPort = (createServer.mock.results[0].value.address() as AddressInfo).port
  } finally {
    createServer.mockRestore()
  }
}

function makeRequest(options: http.RequestOptions, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString() }))
    })
    const deadline = setTimeout(() => req.destroy(new Error('HTTP request exceeded 2 second deadline')), 2000)
    req.on('close', () => clearTimeout(deadline))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

let nextRequestId = 0

async function callMcpTool(port: number, mcpPath: string, toolName: string, args: Record<string, unknown>, requestId: string | number = ++nextRequestId): Promise<any> {
  const jsonRpcRequest = {
    jsonrpc: '2.0',
    id: requestId,
    method: 'tools/call',
    params: { name: toolName, arguments: args }
  }
  const response = await makeRequest({
    hostname: '127.0.0.1',
    port,
    path: mcpPath,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream'
    }
  }, JSON.stringify(jsonRpcRequest))

  expect(response.status).toBe(200)
  let responses: any[]
  if (response.body.trimStart().startsWith('{')) {
    responses = [JSON.parse(response.body)]
  } else {
    // Parse complete SSE events, including multi-line data, rather than taking
    // the first data line (which can miss errors, duplicate IDs, or truncation).
    const events = response.body.replace(/\r\n/g, '\n').split('\n\n')
    expect(events.pop()).toBe('')
    responses = events.flatMap(event => {
      const data = event.split('\n').filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n')
      return data ? [JSON.parse(data)] : []
    })
  }
  const replies = responses.filter(message => 'result' in message || 'error' in message)
  expect(replies).toHaveLength(1)
  expect(replies[0]).toMatchObject({ jsonrpc: '2.0', id: requestId })
  return replies[0]
}

/**
 * Reset FS + settings + in-memory state between tests.
 */
function resetWorld(): void {
  closeAllDatabases()
  listManagers().clear()
  if (fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true })
  }
  fs.mkdirSync(testDir, { recursive: true })
  try { Settings.unsetSync() } catch { /* ignore */ }
  testPort = 0
}

/**
 * Register an account and ensure its per-account DB is initialized.
 */
function makeAccount(slug: string): void {
  addAccount(slug)
  initializeDatabase(slug)
  refreshAccount(slug)
}

describe('MCP Server', () => {
  beforeAll(() => {
    fs.mkdirSync(testDir, { recursive: true })
    Settings.configure({ dir: testDir, fileName: 'settings.json' })
  })

  afterAll(async () => {
    await stopMcpServer().catch(() => { /* ignore */ })
    closeAllDatabases()
    try { Settings.reset() } catch { /* ignore */ }
    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    resetWorld()
  })

  afterEach(async () => {
    await stopMcpServer().catch(() => { /* ignore */ })
  })

  describe('Port Settings', () => {
    it('returns default port 13491 when unset', () => {
      expect(getMcpPort()).toBe(13491)
    })

    it('round-trips port through global-settings', () => {
      setMcpPort(8080)
      expect(getMcpPort()).toBe(8080)
      setMcpPort(3000)
      expect(getMcpPort()).toBe(3000)
    })
  })

  describe('Server Lifecycle', () => {
    it('starts and reports running', async () => {
      expect(isMcpServerRunning()).toBe(false)
      await startTestServer()
      expect(isMcpServerRunning()).toBe(true)
    })

    it('stops and reports not running', async () => {
      await startTestServer()
      await stopMcpServer()
      expect(isMcpServerRunning()).toBe(false)
    })

    it('throws when starting a server that is already running', async () => {
      await startTestServer()
      await expect(startMcpServer(0)).rejects.toThrow('MCP server is already running')
    })

    it('stopMcpServer is a no-op when nothing is running', async () => {
      await stopMcpServer()
      expect(isMcpServerRunning()).toBe(false)
    })
  })

  describe('Health Endpoint', () => {
    it('returns status ok', async () => {
      makeAccount(DEFAULT)
      await startTestServer()

      const response = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/health', method: 'GET'
      })

      expect(response.status).toBe(200)
      expect(JSON.parse(response.body)).toMatchObject({ status: 'ok' })
    })
  })

  describe('HTTP Routing', () => {
    it('returns 404 for non-/mcp endpoints', async () => {
      makeAccount(DEFAULT)
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/unknown', method: 'GET'
      })
      expect(response.status).toBe(404)
    })

    it('returns 404 for GET /mcp', async () => {
      makeAccount(DEFAULT)
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/mcp', method: 'GET'
      })
      expect(response.status).toBe(404)
    })

    it('returns 400 for invalid JSON on POST /mcp', async () => {
      makeAccount(DEFAULT)
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, 'not valid json')
      expect(response.status).toBe(400)
      expect(JSON.parse(response.body).error).toBe('Invalid JSON')
    })

    it('returns 404 when no default account is configured', async () => {
      // No accounts added — hitting /mcp should fail route resolution.
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      expect(response.status).toBe(404)
      expect(JSON.parse(response.body).error).toMatch(/default account/i)
    })

    it('returns 404 for an unknown slug', async () => {
      makeAccount(DEFAULT)
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/mcp/ghost',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      expect(response.status).toBe(404)
      expect(JSON.parse(response.body).error).toMatch(/Unknown account: ghost/)
    })

    it('returns 503 when the account has mcpEnabled === false', async () => {
      makeAccount(DEFAULT)
      setMcpEnabled(DEFAULT, false)
      refreshAccount(DEFAULT)
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      expect(response.status).toBe(503)
      expect(JSON.parse(response.body).error).toMatch(/disabled/i)
    })

    it('/mcp aliases the default account', async () => {
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, 'alice@s.whatsapp.net', 'dm', undefined, 'Alice')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Alice' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].name).toBe('Alice')
    })

    it('/mcp/<slug> routes to the matching account', async () => {
      makeAccount(DEFAULT)
      makeAccount('other')
      chatOps.insert('other', 'bob@s.whatsapp.net', 'dm', undefined, 'Bob')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp/other', 'search_chats', { query: 'Bob' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].name).toBe('Bob')
    })

    it('/mcp/ and /mcp both alias the default account', async () => {
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, 'trailing@s.whatsapp.net', 'dm', undefined, 'Trailing')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp/', 'search_chats', { query: 'Trailing' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
    })
  })

  describe('serverInfo.name stability across accounts', () => {
    async function mcpInitialize(port: number, mcpPath: string): Promise<any> {
      const jsonRpcRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.0.0' }
        }
      }
      const response = await makeRequest({
        hostname: '127.0.0.1',
        port,
        path: mcpPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream'
        }
      }, JSON.stringify(jsonRpcRequest))

      const dataMatch = response.body.match(/data: (.+)\n/)
      if (dataMatch) return JSON.parse(dataMatch[1])
      return JSON.parse(response.body)
    }

    it('returns identical serverInfo.name = "whatsapp-mcp-server" for /mcp and /mcp/<slug>', async () => {
      makeAccount(DEFAULT)
      makeAccount('work')
      await startTestServer()

      const defaultInit = await mcpInitialize(testPort, '/mcp')
      const workInit = await mcpInitialize(testPort, '/mcp/work')

      expect(defaultInit.result.serverInfo.name).toBe('whatsapp-mcp-server')
      expect(workInit.result.serverInfo.name).toBe('whatsapp-mcp-server')
      expect(defaultInit.result.serverInfo.name).toBe(workInit.result.serverInfo.name)

      expect(typeof defaultInit.result.serverInfo.version).toBe('string')
      expect(defaultInit.result.serverInfo.version.length).toBeGreaterThan(0)
      expect(defaultInit.result.serverInfo.version).toBe(workInit.result.serverInfo.version)
    })
  })

  describe('Account Isolation', () => {
    it('keeps chat data separate between accounts', async () => {
      makeAccount(DEFAULT)
      makeAccount('work')
      chatOps.insert(DEFAULT, 'home@s.whatsapp.net', 'dm', undefined, 'Home Chat')
      chatOps.insert('work', 'work@s.whatsapp.net', 'dm', undefined, 'Work Chat')
      await startTestServer()

      const defaultResult = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Chat' })
      const defaultChats = JSON.parse(defaultResult.result.content[0].text)
      expect(defaultChats).toHaveLength(1)
      expect(defaultChats[0].name).toBe('Home Chat')

      const workResult = await callMcpTool(testPort, '/mcp/work', 'search_chats', { query: 'Chat' })
      const workChats = JSON.parse(workResult.result.content[0].text)
      expect(workChats).toHaveLength(1)
      expect(workChats[0].name).toBe('Work Chat')
    })

    it('dispatches send_message to the slug-specific manager', async () => {
      makeAccount(DEFAULT)
      makeAccount('work')

      const defaultSocket = { sendMessage: vi.fn().mockResolvedValue({}) }
      const workSocket = { sendMessage: vi.fn().mockResolvedValue({}) }
      setManager(DEFAULT, { socket: defaultSocket } as any)
      setManager('work', { socket: workSocket } as any)

      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'send_message', { jid: 'x@s.whatsapp.net', text: 'hi-default' })
      await callMcpTool(testPort, '/mcp/work', 'send_message', { jid: 'y@s.whatsapp.net', text: 'hi-work' })

      expect(defaultSocket.sendMessage).toHaveBeenCalledTimes(1)
      expect(defaultSocket.sendMessage).toHaveBeenCalledWith('x@s.whatsapp.net', { text: 'hi-default' })
      expect(workSocket.sendMessage).toHaveBeenCalledTimes(1)
      expect(workSocket.sendMessage).toHaveBeenCalledWith('y@s.whatsapp.net', { text: 'hi-work' })
    })
  })

  describe('Port Conflict Handling', () => {
    async function reservePort(blocking: http.Server): Promise<number> {
      await new Promise<void>((resolve, reject) => {
        blocking.once('error', reject)
        blocking.listen(0, '127.0.0.1', () => {
          blocking.removeListener('error', reject)
          resolve()
        })
      })
      return (blocking.address() as AddressInfo).port
    }

    it('throws when port is already in use', async () => {
      const blocking = http.createServer()
      try {
        const port = await reservePort(blocking)
        await expect(startMcpServer(port)).rejects.toThrow(`Port ${port} is already in use`)
      } finally {
        await new Promise<void>((resolve) => blocking.close(() => resolve()))
      }
    })

    it('allows retry on the same port after the blocker is released', async () => {
      const blocking = http.createServer()
      try {
        const port = await reservePort(blocking)
        await expect(startMcpServer(port)).rejects.toThrow(`Port ${port} is already in use`)
        expect(isMcpServerRunning()).toBe(false)
        await new Promise<void>((resolve) => blocking.close(() => resolve()))

        await startMcpServer(port)
        expect(isMcpServerRunning()).toBe(true)
      } finally {
        await new Promise<void>((resolve) => blocking.close(() => resolve()))
      }
    })

    it('re-rejects with the port-in-use message when retried while still blocked', async () => {
      const blocking = http.createServer()
      try {
        const port = await reservePort(blocking)
        await expect(startMcpServer(port)).rejects.toThrow(`Port ${port} is already in use`)
        await expect(startMcpServer(port)).rejects.toThrow(`Port ${port} is already in use`)
        expect(isMcpServerRunning()).toBe(false)
      } finally {
        await new Promise<void>((resolve) => blocking.close(() => resolve()))
      }
    })
  })

  describe('search_chats Tool', () => {
    beforeEach(() => {
      makeAccount(DEFAULT)
    })

    it('finds chats by name fragment', async () => {
      chatOps.insert(DEFAULT, 'alice@s.whatsapp.net', 'dm', undefined, 'Alice Smith')
      chatOps.insert(DEFAULT, 'bob@s.whatsapp.net', 'dm', undefined, 'Bob Jones')
      chatOps.insert(DEFAULT, 'carol@s.whatsapp.net', 'dm', undefined, 'Carol Alice')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Alice' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(2)
      expect(chats.every((c: any) => c.name.toLowerCase().includes('alice'))).toBe(true)
    })

    it('finds chats by JID fragment', async () => {
      chatOps.insert(DEFAULT, '1234567@s.whatsapp.net', 'dm', undefined, 'User 1234567')
      chatOps.insert(DEFAULT, '9876543@s.whatsapp.net', 'dm', undefined, 'User 9876')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '12345' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].jid).toBe('1234567@s.whatsapp.net')
    })

    it('excludes disabled chats', async () => {
      chatOps.insert(DEFAULT, 'enabled-user@s.whatsapp.net', 'dm', undefined, 'Enabled User')
      chatOps.insert(DEFAULT, 'disabled-user@s.whatsapp.net', 'dm', undefined, 'Disabled User')
      const disabled = chatOps.getByWhatsappJid(DEFAULT, 'disabled-user@s.whatsapp.net') as any
      chatOps.updateEnabled(DEFAULT, disabled.id, false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'User' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].name).toBe('Enabled User')
    })

    it('returns empty array for no matches', async () => {
      chatOps.insert(DEFAULT, 'test@s.whatsapp.net', 'dm', undefined, 'Test Chat')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'nonexistent' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(0)
    })

    it('includes chat type and last activity', async () => {
      chatOps.insert(DEFAULT, 'group@g.us', 'group', undefined, 'Family Group')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].type).toBe('group')
      expect(chats[0]).toHaveProperty('lastActivity')
    })

    it('should show JID instead of Unknown for unnamed chats', async () => {
      // Insert a DM chat with no name; match it via phone-digit search on the
      // linked contact so the name-fallback in the result mapping is exercised.
      contactOps.insert(DEFAULT, 'unnamed@s.whatsapp.net', { phoneNumber: '+15551234567' })
      chatOps.insert(DEFAULT, 'unnamed@s.whatsapp.net', 'dm', undefined, undefined as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '15551234567' })

      const chats = JSON.parse(result.result.content[0].text)
      expect(chats).toHaveLength(1)
      expect(chats[0].name).toBe('unnamed@s.whatsapp.net')
      expect(chats[0].name).not.toBe('Unknown')
    })
  })

  describe('search_chats FTS fuzzy search', () => {
    beforeEach(() => {
      makeAccount(DEFAULT)
    })

    it('grouped-AND: chats matching all query words win over single-word matches', async () => {
      chatOps.insert(DEFAULT, 'family-staff@g.us', 'group', undefined, 'Family Staff')
      chatOps.insert(DEFAULT, 'pang-family@g.us', 'group', undefined, 'Pang Family')
      chatOps.insert(DEFAULT, 'household-staff@g.us', 'group', undefined, 'Household Staff')
      chatOps.insert(DEFAULT, 'noise1@g.us', 'group', undefined, 'Random Group')
      chatOps.insert(DEFAULT, 'noise2@g.us', 'group', undefined, 'Book Lovers')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'family staff' })
      const chats = JSON.parse(result.result.content[0].text)
      const names = chats.map((c: any) => c.name)
      expect(names[0]).toBe('Family Staff')
      const famStaff = chats.find((c: any) => c.name === 'Family Staff')
      expect(famStaff).toBeDefined()
      expect(famStaff.matchedVia).toBe('name')
      for (const other of chats.filter((c: any) => c.name !== 'Family Staff')) {
        expect(famStaff.rank).toBeLessThanOrEqual(other.rank)
      }
      expect(names).not.toContain('Random Group')
      expect(names).not.toContain('Book Lovers')
    })

    it('rank-gap filter prunes weak FTS hits when a strong match exists', async () => {
      chatOps.insert(DEFAULT, 'pang-staff@g.us', 'group', undefined, 'Pang Household Staff')
      chatOps.insert(DEFAULT, 'stanley@g.us', 'group', undefined, 'Stanley')
      chatOps.insert(DEFAULT, 'stanford@g.us', 'group', undefined, 'Stanford')
      chatOps.insert(DEFAULT, 'kevin@g.us', 'group', undefined, 'Kevin Bautista')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'staff' })
      const chats = JSON.parse(result.result.content[0].text)
      const names = chats.map((c: any) => c.name)
      expect(names).toContain('Pang Household Staff')
      expect(names).not.toContain('Stanley')
      expect(names).not.toContain('Stanford')
      expect(names).not.toContain('Kevin Bautista')
    })

    it('tolerates typos via trigram fuzzy matching', async () => {
      chatOps.insert(DEFAULT, 'family@g.us', 'group', undefined, 'Family')
      chatOps.insert(DEFAULT, 'familiar@g.us', 'group', undefined, 'Familiar Faces')
      chatOps.insert(DEFAULT, 'other@g.us', 'group', undefined, 'Soccer Club')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Familly' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats.length).toBeGreaterThan(0)
      expect(chats.map((c: any) => c.name)).toContain('Family')
      expect(chats.map((c: any) => c.name)).not.toContain('Soccer Club')
    })

    it('matches normalized phone numbers (digit-only ≥5 chars)', async () => {
      contactOps.insert(DEFAULT, 'dialed@s.whatsapp.net', { name: 'Dialed Contact', phoneNumber: '+1 (650) 223-4510' })
      chatOps.insert(DEFAULT, 'dialed@s.whatsapp.net', 'dm', undefined, 'Old Name')
      contactOps.insert(DEFAULT, 'other@s.whatsapp.net', { name: 'Other', phoneNumber: '+1 (415) 555-1212' })
      chatOps.insert(DEFAULT, 'other@s.whatsapp.net', 'dm', undefined, 'Other Chat')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '6502234510' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats.length).toBe(1)
      expect(chats[0].jid).toBe('dialed@s.whatsapp.net')
      expect(chats[0].matchedVia).toBe('phone')
    })

    it('matches @lid DM chats via the contact lid → whatsapp_jid bridge', async () => {
      // Contact is keyed by its phone JID; the lid column points at the
      // separate @lid identity. The DM chat row is stored under the @lid JID
      // (real-world layout for LID-only conversations), so the digit-path
      // join must follow contacts.lid → chats.whatsapp_jid to surface it.
      const lidJid = '1234567890@lid'
      contactOps.insert(DEFAULT, '85298081467@s.whatsapp.net', { name: 'LID Owner', phoneNumber: '+85298081467', lid: lidJid })
      chatOps.insert(DEFAULT, lidJid, 'dm', undefined, 'LID Chat')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '85298081467' })
      const chats = JSON.parse(result.result.content[0].text)
      const lidHit = chats.find((c: any) => c.jid === lidJid)
      expect(lidHit).toBeDefined()
      expect(lidHit.matchedVia).toBe('phone')
    })

    it('drops digit-only-name FTS hits when a phone hit exists', async () => {
      contactOps.insert(DEFAULT, 'A@s.whatsapp.net', { name: 'Ingrid P', phoneNumber: '+852 9243 9919' })
      chatOps.insert(DEFAULT, 'A@s.whatsapp.net', 'dm', undefined, 'Ingrid P')
      contactOps.insert(DEFAULT, 'B@s.whatsapp.net', { phoneNumber: '+852 9349 7494' })
      chatOps.insert(DEFAULT, 'B@s.whatsapp.net', 'dm', undefined, '85293497494')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '85292439919' })
      const chats = JSON.parse(result.result.content[0].text)
      const jids = chats.map((c: any) => c.jid)
      expect(jids).toContain('A@s.whatsapp.net')
      expect(jids).not.toContain('B@s.whatsapp.net')
      const ingrid = chats.find((c: any) => c.jid === 'A@s.whatsapp.net')
      expect(ingrid.matchedVia).toBe('phone')
    })

    it('keeps digit-only-name FTS hits when no phone hit fires', async () => {
      contactOps.insert(DEFAULT, 'A@s.whatsapp.net', { name: 'Ingrid P', phoneNumber: '+852 9243 9919' })
      chatOps.insert(DEFAULT, 'A@s.whatsapp.net', 'dm', undefined, 'Ingrid P')
      contactOps.insert(DEFAULT, 'B@s.whatsapp.net', { phoneNumber: '+852 9349 7494' })
      chatOps.insert(DEFAULT, 'B@s.whatsapp.net', 'dm', undefined, '85293497494')
      await startTestServer()

      // "852" is <5 digits so the phone path is skipped; FTS trigram "852"
      // still matches chat B's digit-only name and must survive the filter.
      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: '852' })
      const chats = JSON.parse(result.result.content[0].text)
      const jids = chats.map((c: any) => c.jid)
      expect(jids).toContain('B@s.whatsapp.net')
    })

    it('matches DM chats via contact name even when chat name is stale', async () => {
      contactOps.insert(DEFAULT, 'stale-dm@s.whatsapp.net', { name: 'Zebra Longhorn', phoneNumber: '+1234567000' })
      // Chat name is a stale/null value; contact has the searchable name.
      chatOps.insert(DEFAULT, 'stale-dm@s.whatsapp.net', 'dm', undefined, null as any)
      chatOps.insert(DEFAULT, 'other-dm@s.whatsapp.net', 'dm', undefined, 'Somebody Else')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Zebra' })
      const chats = JSON.parse(result.result.content[0].text)
      const stale = chats.find((c: any) => c.jid === 'stale-dm@s.whatsapp.net')
      expect(stale).toBeDefined()
      expect(stale.matchedVia).toBe('contact')
    })

    it('ranks results with last_activity DESC as tiebreaker', async () => {
      chatOps.insert(DEFAULT, 'old-family@g.us', 'group', undefined, 'Family')
      chatOps.insert(DEFAULT, 'new-family@g.us', 'group', undefined, 'Family')
      const oldChat = chatOps.getByWhatsappJid(DEFAULT, 'old-family@g.us') as any
      const newChat = chatOps.getByWhatsappJid(DEFAULT, 'new-family@g.us') as any
      chatOps.updateLastActivity(DEFAULT, oldChat.id, '2020-01-01T00:00:00Z')
      chatOps.updateLastActivity(DEFAULT, newChat.id, '2025-01-01T00:00:00Z')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family' })
      const chats = JSON.parse(result.result.content[0].text)
      expect(chats.length).toBe(2)
      expect(chats[0].jid).toBe('new-family@g.us')
      expect(chats[1].jid).toBe('old-family@g.us')
    })

    it('excludes disabled chats from FTS and phone results', async () => {
      chatOps.insert(DEFAULT, 'enabled@g.us', 'group', undefined, 'Family Enabled')
      chatOps.insert(DEFAULT, 'disabled@g.us', 'group', undefined, 'Family Disabled')
      const disabled = chatOps.getByWhatsappJid(DEFAULT, 'disabled@g.us') as any
      chatOps.updateEnabled(DEFAULT, disabled.id, false)

      contactOps.insert(DEFAULT, 'disabled-dm@s.whatsapp.net', { name: 'Disabled DM', phoneNumber: '+9998887777' })
      chatOps.insert(DEFAULT, 'disabled-dm@s.whatsapp.net', 'dm', undefined, 'Disabled DM Chat')
      const disabledDm = chatOps.getByWhatsappJid(DEFAULT, 'disabled-dm@s.whatsapp.net') as any
      chatOps.updateEnabled(DEFAULT, disabledDm.id, false)
      await startTestServer()

      const nameRes = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family' })).result.content[0].text)
      expect(nameRes).toHaveLength(1)
      expect(nameRes[0].name).toBe('Family Enabled')

      const phoneRes = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: '9998887777' })).result.content[0].text)
      expect(phoneRes).toHaveLength(0)
    })

    it('returns empty array for an empty query', async () => {
      chatOps.insert(DEFAULT, 'any@g.us', 'group', undefined, 'Any Chat')
      await startTestServer()

      const emptyRes = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: '' })).result.content[0].text)
      expect(emptyRes).toHaveLength(0)

      const tinyRes = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'a' })).result.content[0].text)
      expect(tinyRes).toHaveLength(0)
    })

    it('respects the limit parameter and caps it at 100', async () => {
      for (let i = 0; i < 30; i++) {
        chatOps.insert(DEFAULT, `many-${i}@g.us`, 'group', undefined, `Family Chat ${i}`)
      }
      await startTestServer()

      const defaulted = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family' })).result.content[0].text)
      expect(defaulted).toHaveLength(20)

      const custom = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family', limit: 5 })).result.content[0].text)
      expect(custom).toHaveLength(5)

      const huge = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Family', limit: 5000 })).result.content[0].text)
      expect(huge.length).toBeLessThanOrEqual(100)
    })

    it('updates FTS indexes when chat name or contact name changes', async () => {
      chatOps.insert(DEFAULT, 'renamable@g.us', 'group', undefined, 'Initial Name')
      await startTestServer()

      const initialRes = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Initial' })).result.content[0].text)
      expect(initialRes).toHaveLength(1)

      const chat = chatOps.getByWhatsappJid(DEFAULT, 'renamable@g.us') as any
      chatOps.updateName(DEFAULT, chat.id, 'Renamed Topic')

      const afterOld = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Initial' })).result.content[0].text)
      expect(afterOld).toHaveLength(0)
      const afterNew = JSON.parse((await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Renamed' })).result.content[0].text)
      expect(afterNew).toHaveLength(1)
    })
  })

  describe('get_chat_history Tool', () => {
    beforeEach(() => {
      makeAccount(DEFAULT)
    })

    it('returns error for non-existent chat', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'nonexistent@s.whatsapp.net' })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Chat not found')
    })

    it('returns error for disabled chat', async () => {
      chatOps.insert(DEFAULT, 'disabled@s.whatsapp.net', 'dm', undefined, 'Disabled')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'disabled@s.whatsapp.net') as any
      chatOps.updateEnabled(DEFAULT, chat.id, false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'disabled@s.whatsapp.net' })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Chat is disabled')
    })

    it('returns messages in chronological order', async () => {
      chatOps.insert(DEFAULT, 'history@s.whatsapp.net', 'dm', undefined, 'History Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'history@s.whatsapp.net') as any
      const now = Date.now()
      for (const [id, off, txt] of [['msg-1', 3000, 'First message'], ['msg-2', 2000, 'Second message'], ['msg-3', 1000, 'Third message']] as const) {
        messageOps.insert(DEFAULT, chat.id, id, now - (off as number), 'sender@s.whatsapp.net', JSON.stringify({
          type: 'message', messageId: id, timestamp: new Date(now - (off as number)).toISOString(),
          text: txt, sender: { name: 'Sender', phone: '+123' }
        }), false)
      }
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'history@s.whatsapp.net', limit: 10 })
      const text = result.result.content[0].text
      expect(text.indexOf('First')).toBeLessThan(text.indexOf('Third'))
    })

    it('filters by since parameter', async () => {
      chatOps.insert(DEFAULT, 'since-chat@s.whatsapp.net', 'dm', undefined, 'Since Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'since-chat@s.whatsapp.net') as any
      const now = Date.now()
      const oneHourAgo = now - 60 * 60 * 1000
      const twoHoursAgo = now - 2 * 60 * 60 * 1000
      messageOps.insert(DEFAULT, chat.id, 'old-msg', twoHoursAgo, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'old-msg', timestamp: new Date(twoHoursAgo).toISOString(),
        text: 'OLD_MESSAGE', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chat.id, 'new-msg', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'new-msg', timestamp: new Date(now - 1000).toISOString(),
        text: 'NEW_MESSAGE', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', {
        jid: 'since-chat@s.whatsapp.net',
        since: new Date(oneHourAgo).toISOString()
      })
      const text = result.result.content[0].text
      expect(text).toContain('NEW_MESSAGE')
      expect(text).not.toContain('OLD_MESSAGE')
    })

    it('respects the limit parameter', async () => {
      chatOps.insert(DEFAULT, 'limit-chat@s.whatsapp.net', 'dm', undefined, 'Limit Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'limit-chat@s.whatsapp.net') as any
      const now = Date.now()
      for (let i = 1; i <= 5; i++) {
        messageOps.insert(DEFAULT, chat.id, `limit-msg-${i}`, now - (5 - i) * 1000, 'sender@s.whatsapp.net', JSON.stringify({
          type: 'message', messageId: `limit-msg-${i}`, timestamp: new Date(now - (5 - i) * 1000).toISOString(),
          text: `Message_${i}`, sender: { name: 'Sender', phone: '+123' }
        }), false)
      }
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'limit-chat@s.whatsapp.net', limit: 2 })
      const text = result.result.content[0].text
      expect(text).toContain('Message_4')
      expect(text).toContain('Message_5')
      expect(text).not.toContain('Message_1')
    })

    it('returns (no messages) for an empty chat', async () => {
      chatOps.insert(DEFAULT, 'empty-chat@s.whatsapp.net', 'dm', undefined, 'Empty Chat')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'empty-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toBe('(no messages)')
    })
  })

  describe('history response regressions', () => {
    const jid = 'synthetic-history@g.us'
    const timestamp = Date.parse('2026-10-02T18:31:00.000Z')
    const validMessage = {
      type: 'message', messageId: 'synthetic-message', timestamp: new Date(timestamp).toISOString(),
      text: 'Synthetic body', sender: { name: 'Synthetic Sender', phone: null }
    }

    function seedHistory(slug = DEFAULT, content = JSON.stringify(validMessage)): void {
      makeAccount(slug)
      chatOps.insert(slug, jid, 'group', undefined, `Synthetic ${slug}`)
      const chat = chatOps.getByWhatsappJid(slug, jid) as any
      messageOps.insert(slug, chat.id, 'synthetic-message', timestamp, 'synthetic@s.whatsapp.net', content)
    }

    afterEach(() => vi.restoreAllMocks())

    it('preserves IDs, filtering, and chronological output on repeated reads', async () => {
      seedHistory()
      const chat = chatOps.getByWhatsappJid(DEFAULT, jid) as any
      messageOps.insert(DEFAULT, chat.id, 'synthetic-newer', timestamp + 1000, 'synthetic@s.whatsapp.net',
        JSON.stringify({ ...validMessage, messageId: 'synthetic-newer', timestamp: new Date(timestamp + 1000).toISOString() }))
      await startTestServer()
      for (const requestId of [0, 'history-repeat', 42]) {
        const response = await callMcpTool(testPort, '/mcp', 'get_chat_history', {
          jid, since: '2026-10-02T18:30:00.000Z', limit: 16, includeMessageIds: true
        }, requestId)
        expect(response.result.isError).not.toBe(true)
        expect(response.result.structuredContent.messages.map((m: any) => [m.messageId, m.timestamp])).toEqual([
          ['synthetic-message', new Date(timestamp).toISOString()],
          ['synthetic-newer', new Date(timestamp + 1000).toISOString()]
        ])
      }
      const filtered = await callMcpTool(testPort, '/mcp', 'get_chat_history', {
        jid, since: new Date(timestamp + 1000).toISOString(), limit: 128, includeMessageIds: true
      })
      expect(filtered.result.structuredContent.messages.map((m: any) => m.messageId)).toEqual(['synthetic-newer'])
    })

    it.each([
      ['same account, distinct IDs', DEFAULT, 'second-history'],
      ['same account, reused ID', DEFAULT, 'first-history'],
      ['different accounts, reused ID', 'work', 'first-history']
    ])('finishes overlapping histories: %s', async (_name, secondSlug, secondId) => {
      seedHistory()
      const secondJid = secondSlug === DEFAULT ? 'synthetic-second@g.us' : jid
      if (secondSlug !== DEFAULT) {
        seedHistory(secondSlug)
      } else {
        chatOps.insert(DEFAULT, secondJid, 'group', undefined, 'Synthetic second chat')
        const chat = chatOps.getByWhatsappJid(DEFAULT, secondJid) as any
        messageOps.insert(DEFAULT, chat.id, 'synthetic-second-message', timestamp, 'synthetic@s.whatsapp.net',
          JSON.stringify({ ...validMessage, messageId: 'synthetic-second-message', text: 'Different synthetic body' }))
      }
      await startTestServer()
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let held = false
      const originalSend = StreamableHTTPServerTransport.prototype.send
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'send').mockImplementation(async function (this: StreamableHTTPServerTransport, message, options) {
        if (!held && 'id' in message && message.id === 'first-history') {
          held = true
          await gate
        }
        return originalSend.call(this, message, options)
      })
      const first = callMcpTool(testPort, '/mcp', 'get_chat_history', { jid, includeMessageIds: true }, 'first-history')
      // Observe rejections immediately even when the second request fails first.
      const firstSettled = Promise.allSettled([first])
      try {
        await vi.waitFor(() => expect(held).toBe(true))
        const second = await callMcpTool(testPort, `/mcp/${secondSlug}`, 'get_chat_history', { jid: secondJid, includeMessageIds: true }, secondId)
        expect(second.result.structuredContent.chat.jid).toBe(secondJid)
        expect(second.result.structuredContent.chat.name).toBe(secondSlug === DEFAULT ? 'Synthetic second chat' : `Synthetic ${secondSlug}`)
        expect(second.result.structuredContent.messages[0].messageId).toBe(secondSlug === DEFAULT ? 'synthetic-second-message' : 'synthetic-message')
      } finally {
        release()
        await firstSettled
      }
      const response = await first
      expect(response.result.structuredContent.chat.name).toBe(`Synthetic ${DEFAULT}`)
      expect(response.result.structuredContent.messages[0].messageId).toBe('synthetic-message')
      // Closing either connection must not poison the next request.
      const after = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid })
      expect(after.result.isError).not.toBe(true)
    })

    it('returns a matching JSON-RPC error for connection setup failures and can retry', async () => {
      seedHistory()
      const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(McpServer.prototype, 'connect').mockRejectedValueOnce(new Error('PRIVATE_SYNTHETIC_BODY'))
      await startTestServer()
      const failed = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/mcp', method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'get_chat_history', arguments: { jid } } }))
      expect(failed.status).toBe(500)
      expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', id: 0, error: { code: -32603, message: 'Internal server error' } })
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('PRIVATE_SYNTHETIC_BODY')
      const retry = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid })
      expect(retry.result.isError).not.toBe(true)
    })

    it('reports database failures without echoing exception details', async () => {
      seedHistory()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(messageOps, 'getByChatId').mockImplementationOnce(() => { throw new Error('PRIVATE_SYNTHETIC_BODY') })
      await startTestServer()
      const response = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid })
      expect(response.result.isError).toBe(true)
      expect(response.result.structuredContent).toMatchObject({ errorKind: 'history_read_failed', stage: 'read' })
      expect(JSON.stringify(response)).not.toContain('PRIVATE_SYNTHETIC_BODY')
    })

    it('reports invalid stored reaction timestamps as an explicit history error', async () => {
      seedHistory()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const chat = chatOps.getByWhatsappJid(DEFAULT, jid) as any
      reactionOps.upsert(DEFAULT, {
        targetMessageId: 'synthetic-message', chatId: chat.id,
        reactorJid: 'synthetic@s.whatsapp.net', emoji: '👍', isFromMe: false, timestamp: 1e20
      })
      await startTestServer()
      const response = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid })
      expect(response.result.isError).toBe(true)
      expect(response.result.structuredContent).toMatchObject({ errorKind: 'history_read_failed', stage: 'reactions' })
    })

    it('returns a matching error when stored system details exceed JSON serialization depth', async () => {
      // JSON.parse accepts deeper nesting than JSON.stringify. The number-change
      // compact formatter only reads the named fields, leaving nested details for
      // structured output and the eventual transport encoder.
      const content = '{"type":"system","messageId":"deep-system","timestamp":"2026-10-02T18:31:00.000Z",' +
        '"systemType":"number_change","details":{"userName":"Synthetic","nested":' +
        '{"nested":'.repeat(10000) + '0' + '}'.repeat(10000) + '}}'
      seedHistory(DEFAULT, content)
      await startTestServer()
      const response = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid }, 'deep-history')
      expect(response.result.isError).toBe(true)
      expect(response.result.structuredContent).toMatchObject({ errorKind: 'history_read_failed', stage: 'serialize' })
    })

    it.each([
      ['invalid JSON', '{"text":"PRIVATE_SYNTHETIC_BODY",', 'transform'],
      ['null message', 'null', 'transform'],
      ['invalid sender', JSON.stringify({ ...validMessage, sender: { name: { private: 'PRIVATE_SYNTHETIC_BODY' }, phone: null } }), 'transform'],
      ['invalid edit text', JSON.stringify({ ...validMessage, type: 'message_edited', editedMessage: { originalText: null, newText: { private: 'PRIVATE_SYNTHETIC_BODY' } } }), 'serialize'],
      ['invalid output type', JSON.stringify({ ...validMessage, type: 'PRIVATE_SYNTHETIC_BODY' }), 'validate']
    ])('returns an explicit body-free error for %s and leaves other chats readable', async (_name, content, stage) => {
      seedHistory(DEFAULT, content)
      chatOps.insert(DEFAULT, 'healthy@g.us', 'group', undefined, 'Healthy synthetic chat')
      const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await startTestServer()
      const response = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid, includeMessageIds: true }, 'bad-history')
      expect(response.result.isError).toBe(true)
      expect(response.result.structuredContent).toMatchObject({
        errorKind: 'history_read_failed', stage
      })
      expect(z.object(chatHistoryOutputShape).safeParse(response.result.structuredContent).success).toBe(true)
      expect(diagnostics).toHaveBeenCalledWith('[MCP] get_chat_history failed', { stage, rowId: stage === 'transform' ? 1 : undefined })
      expect(JSON.stringify(response)).not.toContain('PRIVATE_SYNTHETIC_BODY')
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('PRIVATE_SYNTHETIC_BODY')
      const healthy = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'healthy@g.us' }, 'healthy-history')
      expect(healthy.result.isError).not.toBe(true)
      expect(healthy.result.structuredContent.messages).toEqual([])
    })
  })

  describe('get_recent_messages Tool', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('returns messages across multiple chats', async () => {
      chatOps.insert(DEFAULT, 'chat-a@s.whatsapp.net', 'dm', undefined, 'Chat A')
      chatOps.insert(DEFAULT, 'chat-b@s.whatsapp.net', 'dm', undefined, 'Chat B')
      const chatA = chatOps.getByWhatsappJid(DEFAULT, 'chat-a@s.whatsapp.net') as any
      const chatB = chatOps.getByWhatsappJid(DEFAULT, 'chat-b@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chatA.id, 'msg-a', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-a', timestamp: new Date(now - 1000).toISOString(),
        text: 'Message in Chat A', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chatB.id, 'msg-b', now - 500, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-b', timestamp: new Date(now - 500).toISOString(),
        text: 'Message in Chat B', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', {
        since: new Date(now - 5000).toISOString(), limit: 100
      })
      const text = result.result.content[0].text
      expect(text).toContain('Chat A')
      expect(text).toContain('Chat B')
      expect(text).toContain('Message in Chat A')
      expect(text).toContain('Message in Chat B')
    })

    it('excludes disabled chats', async () => {
      chatOps.insert(DEFAULT, 'enabled-recent@s.whatsapp.net', 'dm', undefined, 'Enabled Recent')
      chatOps.insert(DEFAULT, 'disabled-recent@s.whatsapp.net', 'dm', undefined, 'Disabled Recent')
      const enabled = chatOps.getByWhatsappJid(DEFAULT, 'enabled-recent@s.whatsapp.net') as any
      const disabled = chatOps.getByWhatsappJid(DEFAULT, 'disabled-recent@s.whatsapp.net') as any
      chatOps.updateEnabled(DEFAULT, disabled.id, false)
      const now = Date.now()
      messageOps.insert(DEFAULT, enabled.id, 'enabled-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'enabled-msg', timestamp: new Date(now).toISOString(),
        text: 'ENABLED_MSG', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, disabled.id, 'disabled-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'disabled-msg', timestamp: new Date(now).toISOString(),
        text: 'DISABLED_MSG', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: new Date(now - 5000).toISOString() })
      const text = result.result.content[0].text
      expect(text).toContain('ENABLED_MSG')
      expect(text).not.toContain('DISABLED_MSG')
    })

    it('respects the limit parameter', async () => {
      chatOps.insert(DEFAULT, 'limit-recent@s.whatsapp.net', 'dm', undefined, 'Limit Recent')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'limit-recent@s.whatsapp.net') as any
      const now = Date.now()
      for (let i = 1; i <= 10; i++) {
        messageOps.insert(DEFAULT, chat.id, `rlimit-${i}`, now - (10 - i) * 100, 'sender@s.whatsapp.net', JSON.stringify({
          type: 'message', messageId: `rlimit-${i}`, timestamp: new Date(now - (10 - i) * 100).toISOString(),
          text: `RecentLimitMsg${i}`, sender: { name: 'Sender', phone: '+123' }
        }), false)
      }
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', {
        since: new Date(now - 5000).toISOString(), limit: 3
      })
      const text = result.result.content[0].text
      expect(text).toContain('RecentLimitMsg10')
      expect(text).toContain('RecentLimitMsg9')
      expect(text).toContain('RecentLimitMsg8')
      expect(text).not.toMatch(/RecentLimitMsg1[^\d]/)
      expect(text).not.toContain('RecentLimitMsg2')
    })

    it('returns (no recent messages) when nothing matches', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: new Date().toISOString() })
      expect(result.result.content[0].text).toBe('(no recent messages)')
    })
  })

  describe('get_unread_messages Tool', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('respects the provided since parameter', async () => {
      chatOps.insert(DEFAULT, 'unread-chat@s.whatsapp.net', 'dm', undefined, 'Unread Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'unread-chat@s.whatsapp.net') as any
      const now = Date.now()
      const oneHourAgo = now - 60 * 60 * 1000
      messageOps.insert(DEFAULT, chat.id, 'unread-msg', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'unread-msg', timestamp: new Date(now - 1000).toISOString(),
        text: 'UNREAD_MESSAGE', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', { since: new Date(oneHourAgo).toISOString() })
      expect(result.result.content[0].text).toContain('UNREAD_MESSAGE')
    })

    it('updates the last_unread_check setting', async () => {
      expect(settingOps.get(DEFAULT, 'last_unread_check')).toBeNull()
      await startTestServer()
      await callMcpTool(testPort, '/mcp', 'get_unread_messages', {})
      const after = settingOps.get(DEFAULT, 'last_unread_check')
      expect(after).not.toBeNull()
      expect(Date.now() - new Date(after!).getTime()).toBeLessThan(5000)
    })

    it('uses last_unread_check as the default since', async () => {
      chatOps.insert(DEFAULT, 'unread-default@s.whatsapp.net', 'dm', undefined, 'Unread Default')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'unread-default@s.whatsapp.net') as any
      const now = Date.now()
      settingOps.set(DEFAULT, 'last_unread_check', new Date(now - 5 * 60 * 1000).toISOString())
      messageOps.insert(DEFAULT, chat.id, 'recent-unread', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'recent-unread', timestamp: new Date(now - 1000).toISOString(),
        text: 'RECENT_UNREAD', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', {})
      expect(result.result.content[0].text).toContain('RECENT_UNREAD')
    })

    it('defaults to 24h ago when no last_unread_check', async () => {
      const before = Date.now()
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', {})
      expect(result.result.content[0].text).toBe('(no unread messages)')
      const sinceTs = new Date(result.result.structuredContent.since).getTime()
      const dayAgo = before - 24 * 60 * 60 * 1000
      expect(sinceTs).toBeGreaterThanOrEqual(dayAgo - 5000)
      expect(sinceTs).toBeLessThanOrEqual(dayAgo + 5000)
    })
  })

  describe('Reactions in tool output', () => {
    const CHAT_JID = 'react-chat@s.whatsapp.net'
    const REACTOR_JID = '15551234567@s.whatsapp.net'
    let chatId: number
    let now: number

    beforeEach(() => {
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, CHAT_JID, 'dm', undefined, 'React Chat')
      chatId = (chatOps.getByWhatsappJid(DEFAULT, CHAT_JID) as any).id
      contactOps.insert(DEFAULT, REACTOR_JID, { name: 'Alice', phoneNumber: '+15551234567' })
      now = Date.now()
      messageOps.insert(DEFAULT, chatId, 'reacted-msg', now - 2000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'reacted-msg', timestamp: new Date(now - 2000).toISOString(),
        text: 'hello', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chatId, 'plain-msg', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'plain-msg', timestamp: new Date(now - 1000).toISOString(),
        text: 'no reactions here', sender: { name: 'Sender', phone: '+123' }
      }), false)
      reactionOps.upsert(DEFAULT, { targetMessageId: 'reacted-msg', chatId, reactorJid: REACTOR_JID, emoji: '👍', isFromMe: false, timestamp: now - 1500 })
      reactionOps.upsert(DEFAULT, { targetMessageId: 'reacted-msg', chatId, reactorJid: 'me', emoji: '❤️', isFromMe: true, timestamp: now - 1400 })
    })

    function assertReactions(text: string, messages: any[], meLabel: string, meSender: { name: string; phone: string | null }) {
      expect(text).toContain(`Sender:+123 > hello [reactions: 👍 Alice:+15551234567, ❤️ ${meLabel}]`)
      expect(text).toContain('Sender:+123 > no reactions here\n')
      expect(text).not.toContain('no reactions here [reactions')

      const reacted = messages.find((m: any) => m.text === 'hello')
      const plain = messages.find((m: any) => m.text === 'no reactions here')
      expect(reacted.reactions).toEqual([
        { emoji: '👍', sender: { name: 'Alice', phone: '+15551234567', isMe: false }, timestamp: new Date(now - 1500).toISOString() },
        { emoji: '❤️', sender: { ...meSender, isMe: true }, timestamp: new Date(now - 1400).toISOString() }
      ])
      expect('reactions' in plain).toBe(false)
    }

    it('get_chat_history includes reactions in text and structured output', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: CHAT_JID })
      assertReactions(result.result.content[0].text + '\n', result.result.structuredContent.messages, '(me)', { name: '(me)', phone: null })
    })

    it('get_chat_history uses meIdentity for own reactions when configured', async () => {
      settingOps.set(DEFAULT, 'user_display_name', 'Me')
      settingOps.set(DEFAULT, 'user_phone', '+9876543210')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: CHAT_JID })
      assertReactions(result.result.content[0].text + '\n', result.result.structuredContent.messages, 'Me:+9876543210', { name: 'Me', phone: '+9876543210' })
    })

    it('get_recent_messages includes reactions in text and structured output', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: new Date(now - 10000).toISOString() })
      const chat = result.result.structuredContent.chats.find((c: any) => c.chat.jid === CHAT_JID)
      assertReactions(result.result.content[0].text, chat.messages, '(me)', { name: '(me)', phone: null })
    })

    it('get_unread_messages includes reactions in text and structured output', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', { since: new Date(now - 10000).toISOString() })
      const chat = result.result.structuredContent.chats.find((c: any) => c.chat.jid === CHAT_JID)
      assertReactions(result.result.content[0].text, chat.messages, '(me)', { name: '(me)', phone: null })
    })

    describe('batching across multiple chats', () => {
      const CHAT_B_JID = 'react-chat-b@s.whatsapp.net'
      const CHAT_C_JID = 'react-chat-c@s.whatsapp.net'

      beforeEach(() => {
        chatOps.insert(DEFAULT, CHAT_B_JID, 'dm', undefined, 'React Chat B')
        chatOps.insert(DEFAULT, CHAT_C_JID, 'group', undefined, 'React Chat C')
        const chatB = (chatOps.getByWhatsappJid(DEFAULT, CHAT_B_JID) as any).id
        const chatC = (chatOps.getByWhatsappJid(DEFAULT, CHAT_C_JID) as any).id
        messageOps.insert(DEFAULT, chatB, 'b-msg', now - 900, 'sender@s.whatsapp.net', JSON.stringify({
          type: 'message', messageId: 'b-msg', timestamp: new Date(now - 900).toISOString(),
          text: 'chat b text', sender: { name: 'Sender', phone: '+123' }
        }), false)
        messageOps.insert(DEFAULT, chatC, 'c-msg', now - 800, 'sender@s.whatsapp.net', JSON.stringify({
          type: 'message', messageId: 'c-msg', timestamp: new Date(now - 800).toISOString(),
          text: 'chat c text', sender: { name: 'Sender', phone: '+123' }
        }), false)
        reactionOps.upsert(DEFAULT, { targetMessageId: 'b-msg', chatId: chatB, reactorJid: REACTOR_JID, emoji: '😂', isFromMe: false, timestamp: now - 850 })
        reactionOps.upsert(DEFAULT, { targetMessageId: 'c-msg', chatId: chatC, reactorJid: 'me', emoji: '🔥', isFromMe: true, timestamp: now - 750 })
      })

      afterEach(() => { vi.restoreAllMocks() })

      function assertBatched(spy: ReturnType<typeof vi.spyOn>, text: string, chats: any[]) {
        expect(spy).toHaveBeenCalledTimes(1)
        expect([...(spy.mock.calls[0][1] as string[])].sort()).toEqual(['b-msg', 'c-msg', 'plain-msg', 'reacted-msg'])

        expect(text).toContain('Sender:+123 > hello [reactions: 👍 Alice:+15551234567, ❤️ (me)]')
        expect(text).toContain('Sender:+123 > chat b text [reactions: 😂 Alice:+15551234567]')
        expect(text).toContain('Sender:+123 > chat c text [reactions: 🔥 (me)]')
        expect(text).toContain('Sender:+123 > no reactions here\n')
        expect(text.indexOf('=== React Chat C ===')).toBeLessThan(text.indexOf('=== React Chat B ==='))
        expect(text.indexOf('=== React Chat B ===')).toBeLessThan(text.indexOf('=== React Chat ==='))

        const byJid = new Map(chats.map((c: any) => [c.chat.jid, c.messages]))
        expect(byJid.get(CHAT_B_JID)[0].reactions).toEqual([
          { emoji: '😂', sender: { name: 'Alice', phone: '+15551234567', isMe: false }, timestamp: new Date(now - 850).toISOString() }
        ])
        expect(byJid.get(CHAT_C_JID)[0].reactions).toEqual([
          { emoji: '🔥', sender: { name: '(me)', phone: null, isMe: true }, timestamp: new Date(now - 750).toISOString() }
        ])
        expect(byJid.get(CHAT_JID).find((m: any) => m.text === 'hello').reactions).toHaveLength(2)
        expect('reactions' in byJid.get(CHAT_JID).find((m: any) => m.text === 'no reactions here')).toBe(false)
      }

      it('get_recent_messages loads reactions for all chats in a single query', async () => {
        const spy = vi.spyOn(reactionOps, 'getByTargetMessageIds')
        await startTestServer()
        const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: new Date(now - 10000).toISOString() })
        assertBatched(spy, result.result.content[0].text, result.result.structuredContent.chats)
      })

      it('get_unread_messages loads reactions for all chats in a single query', async () => {
        const spy = vi.spyOn(reactionOps, 'getByTargetMessageIds')
        await startTestServer()
        const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', { since: new Date(now - 10000).toISOString() })
        assertBatched(spy, result.result.content[0].text, result.result.structuredContent.chats)
      })
    })

    it('leaves output byte-identical when no reactions are stored', async () => {
      reactionOps.remove(DEFAULT, 'reacted-msg', REACTOR_JID)
      reactionOps.remove(DEFAULT, 'reacted-msg', 'me')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: CHAT_JID })
      const text = result.result.content[0].text
      expect(text).not.toContain('[reactions')
      expect(text).toContain('Sender:+123 > hello\nSender:+123 > no reactions here')
      for (const m of result.result.structuredContent.messages) expect('reactions' in m).toBe(false)
    })
  })

  describe('send_message Tool', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('returns error when the account has no manager', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toBe('WhatsApp is not connected')
    })

    it('returns error for missing attachment', async () => {
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello', attachmentPath: '/nonexistent/file.jpg'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Attachment file not found')
    })

    it('sends text messages successfully', async () => {
      const socket = { sendMessage: vi.fn().mockResolvedValue({}) }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello World'
      })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[0].text).toBe('Message sent to recipient@s.whatsapp.net')
      expect(socket.sendMessage).toHaveBeenCalledWith('recipient@s.whatsapp.net', { text: 'Hello World' })
    })

    it('re-sets presence to unavailable after a successful text send', async () => {
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({}),
        sendPresenceUpdate: vi.fn().mockResolvedValue(undefined)
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello World'
      })
      expect(result.result.isError).toBeFalsy()
      expect(socket.sendPresenceUpdate).toHaveBeenCalledTimes(1)
      expect(socket.sendPresenceUpdate).toHaveBeenCalledWith('unavailable')
    })

    it('re-sets presence to unavailable after a successful media send', async () => {
      const imagePath = require('path').join(testDir, 'presence-test.jpg')
      fs.writeFileSync(imagePath, Buffer.from('jpeg-bytes'))
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({ key: { id: 'M1' } }),
        sendPresenceUpdate: vi.fn().mockResolvedValue(undefined)
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'pic', attachmentPath: imagePath
      })
      expect(result.result.isError).toBeFalsy()
      expect(socket.sendPresenceUpdate).toHaveBeenCalledTimes(1)
      expect(socket.sendPresenceUpdate).toHaveBeenCalledWith('unavailable')
    })

    it('does not touch presence when the send fails', async () => {
      const socket = {
        sendMessage: vi.fn().mockRejectedValue(new Error('Network error')),
        sendPresenceUpdate: vi.fn().mockResolvedValue(undefined)
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBe(true)
      expect(socket.sendPresenceUpdate).not.toHaveBeenCalled()
    })

    it('still reports success when the presence update fails', async () => {
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({}),
        sendPresenceUpdate: vi.fn().mockRejectedValue(new Error('presence boom'))
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[0].text).toBe('Message sent to recipient@s.whatsapp.net')
    })

    it('propagates send failures as error content', async () => {
      const socket = { sendMessage: vi.fn().mockRejectedValue(new Error('Network error')) }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Failed to send message')
      expect(result.result.content[0].text).toContain('Network error')
    })
  })

  describe('Identity Resolution', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('honors meIdentity for isFromMe detection', async () => {
      settingOps.set(DEFAULT, 'user_display_name', 'Me')
      settingOps.set(DEFAULT, 'user_phone', '+1234567890')
      chatOps.insert(DEFAULT, 'me-chat@s.whatsapp.net', 'dm', undefined, 'Me Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'me-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'my-msg', now, '1234567890@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'my-msg', timestamp: new Date(now).toISOString(),
        text: 'My own message', sender: { name: 'Unknown', phone: '+1234567890' }, isFromMe: false
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'me-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('My own message')
    })

    it('resolves LID contacts', async () => {
      const lidJid = 'lid-value-abc@lid'
      contactOps.insert(DEFAULT, 'some-jid@s.whatsapp.net', { name: 'LID User Name', phoneNumber: '+9999999999', lid: lidJid })
      chatOps.insert(DEFAULT, 'lid-chat@s.whatsapp.net', 'dm', undefined, 'LID Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'lid-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'lid-msg', now, lidJid, JSON.stringify({
        type: 'message', messageId: 'lid-msg', timestamp: new Date(now).toISOString(),
        text: 'Message from LID', sender: { name: 'Unknown', phone: null }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'lid-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('LID User Name')
    })

    it('falls back to contact lookup by phone number', async () => {
      contactOps.insert(DEFAULT, 'other-jid@s.whatsapp.net', { name: 'Phone Contact', phoneNumber: '+5551234567' })
      chatOps.insert(DEFAULT, 'phone-chat@s.whatsapp.net', 'dm', undefined, 'Phone Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'phone-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'phone-msg', now, '5551234567@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'phone-msg', timestamp: new Date(now).toISOString(),
        text: 'Message from phone contact', sender: { name: 'Unknown', phone: '+5551234567' }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'phone-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('Phone Contact')
    })

    it('formats Unknown with JID when no contact info exists', async () => {
      chatOps.insert(DEFAULT, 'unknown-chat@s.whatsapp.net', 'dm', undefined, 'Unknown Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'unknown-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'unknown-msg', now, 'unknown-sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'unknown-msg', timestamp: new Date(now).toISOString(),
        text: 'Message from unknown', sender: { name: 'Unknown', phone: null }
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'unknown-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('unknown-sender')
    })
  })

  describe('DM Sender Attribution', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('incoming DM: sender shows contact identity with isMe=false', async () => {
      const contactJid = '1234567890@s.whatsapp.net'
      contactOps.insert(DEFAULT, contactJid, { name: 'Alice Contact', phoneNumber: '+1234567890' })
      chatOps.insert(DEFAULT, contactJid, 'dm', undefined, 'Alice Contact')
      const chat = chatOps.getByWhatsappJid(DEFAULT, contactJid) as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'in-1', now, contactJid, JSON.stringify({
        type: 'message', messageId: 'in-1', timestamp: new Date(now).toISOString(),
        text: 'Hi from Alice', sender: { name: '+1234567890', phone: '+1234567890' }, isFromMe: false
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: contactJid })
      const sc = result.result.structuredContent
      expect(sc.messages).toHaveLength(1)
      expect(sc.messages[0].sender.name).toBe('Alice Contact')
      expect(sc.messages[0].sender.phone).toBe('+1234567890')
      expect(sc.messages[0].sender.isMe).toBe(false)
      expect(result.result.content[0].text).toContain('Alice Contact:+1234567890 > Hi from Alice')
    })

    it('outgoing DM with meIdentity: sender shows user identity with isMe=true', async () => {
      settingOps.set(DEFAULT, 'user_display_name', 'My Name')
      settingOps.set(DEFAULT, 'user_phone', '+9998887777')
      const contactJid = '1234567890@s.whatsapp.net'
      contactOps.insert(DEFAULT, contactJid, { name: 'Alice Contact', phoneNumber: '+1234567890' })
      chatOps.insert(DEFAULT, contactJid, 'dm', undefined, 'Alice Contact')
      const chat = chatOps.getByWhatsappJid(DEFAULT, contactJid) as any
      const now = Date.now()
      // Transformer stores fromMe DM sender as meIdentity (after the fix).
      messageOps.insert(DEFAULT, chat.id, 'out-1', now, contactJid, JSON.stringify({
        type: 'message', messageId: 'out-1', timestamp: new Date(now).toISOString(),
        text: 'Hi from me', sender: { name: 'My Name', phone: '+9998887777' }, isFromMe: true
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: contactJid })
      const sc = result.result.structuredContent
      expect(sc.messages).toHaveLength(1)
      expect(sc.messages[0].sender.name).toBe('My Name')
      expect(sc.messages[0].sender.phone).toBe('+9998887777')
      expect(sc.messages[0].sender.isMe).toBe(true)
      // Critical: must NOT show contact identity for fromMe messages.
      expect(sc.messages[0].sender.name).not.toBe('Alice Contact')
      expect(sc.messages[0].sender.phone).not.toBe('+1234567890')
      expect(result.result.content[0].text).toContain('My Name:+9998887777 > Hi from me')
      expect(result.result.content[0].text).not.toContain('Alice Contact:+1234567890 > Hi from me')
    })

    it('outgoing DM without meIdentity: sender falls back to (me) with isMe=true', async () => {
      // Intentionally do NOT set user_display_name / user_phone.
      const contactJid = 'opaque-dm-recipient@s.whatsapp.net'
      chatOps.insert(DEFAULT, contactJid, 'dm', undefined, 'Opaque DM')
      const chat = chatOps.getByWhatsappJid(DEFAULT, contactJid) as any
      const now = Date.now()
      // Transformer fallback when no meIdentity is known.
      messageOps.insert(DEFAULT, chat.id, 'out-noid-1', now, contactJid, JSON.stringify({
        type: 'message', messageId: 'out-noid-1', timestamp: new Date(now).toISOString(),
        text: 'Hi from me anonymous', sender: { name: '(me)', phone: null }, isFromMe: true
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: contactJid })
      const sc = result.result.structuredContent
      expect(sc.messages).toHaveLength(1)
      expect(sc.messages[0].sender.name).toBe('(me)')
      expect(sc.messages[0].sender.isMe).toBe(true)
      // Compact text uses isFromMe directly, so prefix is "(me) >".
      expect(result.result.content[0].text).toContain('(me) > Hi from me anonymous')
    })

    it('outgoing group message with meIdentity: sender shows user identity (regression)', async () => {
      settingOps.set(DEFAULT, 'user_display_name', 'My Name')
      settingOps.set(DEFAULT, 'user_phone', '+9998887777')
      const groupJid = 'family@g.us'
      chatOps.insert(DEFAULT, groupJid, 'group', undefined, 'Family Group')
      const chat = chatOps.getByWhatsappJid(DEFAULT, groupJid) as any
      const now = Date.now()
      // In a group, sender_jid is the participant; for fromMe the participant
      // would normally be the user's own JID, but stored sender already reflects
      // meIdentity from the transformer step.
      messageOps.insert(DEFAULT, chat.id, 'group-out-1', now, '9998887777@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'group-out-1', timestamp: new Date(now).toISOString(),
        text: 'Hello group', sender: { name: 'My Name', phone: '+9998887777' }, isFromMe: true
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: groupJid })
      const sc = result.result.structuredContent
      expect(sc.messages).toHaveLength(1)
      expect(sc.messages[0].sender.name).toBe('My Name')
      expect(sc.messages[0].sender.phone).toBe('+9998887777')
      expect(sc.messages[0].sender.isMe).toBe(true)
      expect(result.result.content[0].text).toContain('My Name:+9998887777 > Hello group')
    })
  })

  describe('Sender Name Priority', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    async function insertSenderAndCallHistory(opts: {
      jid: string
      contact: Parameters<typeof contactOps.insert>[2]
      senderPhone: string | null
    }): Promise<string> {
      const senderJid = opts.jid
      contactOps.insert(DEFAULT, senderJid, opts.contact)
      const chatJid = `priority-${senderJid}`
      chatOps.insert(DEFAULT, chatJid, 'dm', undefined, 'Priority Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, chatJid) as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, `priority-msg-${senderJid}`, now, senderJid, JSON.stringify({
        type: 'message', messageId: `priority-msg-${senderJid}`, timestamp: new Date(now).toISOString(),
        text: 'priority test', sender: { name: 'Unknown', phone: opts.senderPhone }
      }), false)
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: chatJid })
      return result.result.content[0].text as string
    }

    it('prefers name over verified_name, push_name and phone', async () => {
      const text = await insertSenderAndCallHistory({
        jid: 'prio-name@s.whatsapp.net',
        contact: { name: 'Address Book Name', verifiedName: 'Verified Co', pushName: 'Push Handle', phoneNumber: '+1110000001' },
        senderPhone: null
      })
      expect(text).toContain('Address Book Name')
      expect(text).not.toContain('Verified Co')
      expect(text).not.toContain('Push Handle')
    })

    it('falls back to verified_name when name is missing', async () => {
      const text = await insertSenderAndCallHistory({
        jid: 'prio-verified@s.whatsapp.net',
        contact: { verifiedName: 'Verified Business', pushName: 'Push Handle', phoneNumber: '+1110000002' },
        senderPhone: null
      })
      expect(text).toContain('Verified Business')
      expect(text).not.toContain('Push Handle')
    })

    it('falls back to push_name when name and verified_name are missing', async () => {
      const text = await insertSenderAndCallHistory({
        jid: 'prio-push@s.whatsapp.net',
        contact: { pushName: 'Push Display', phoneNumber: '+1110000003' },
        senderPhone: null
      })
      expect(text).toContain('Push Display')
    })

    it('falls back to phone when no contact display name is set', async () => {
      const text = await insertSenderAndCallHistory({
        jid: '1110000004@s.whatsapp.net',
        contact: { phoneNumber: '+1110000004' },
        senderPhone: null
      })
      expect(text).toContain('+1110000004')
    })

    it('walks the full name → verified_name → push_name → phone → Unknown_<jid> ladder by mutating one row', async () => {
      // Non-numeric local-part so extractPhoneFromJid returns null after
      // phone_number is wiped on the last step; otherwise the resolver would
      // synthesize a phone from the JID and the final stage would not trip.
      const senderJid = 'prio-ladder@s.whatsapp.net'
      contactOps.insert(DEFAULT, senderJid, {
        name: 'Address Book Name',
        verifiedName: 'Verified Co',
        pushName: 'Push Handle',
        phoneNumber: '+1110000005'
      })
      chatOps.insert(DEFAULT, 'ladder-chat@s.whatsapp.net', 'dm', undefined, 'Ladder Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'ladder-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'ladder-msg', now, senderJid, JSON.stringify({
        type: 'message', messageId: 'ladder-msg', timestamp: new Date(now).toISOString(),
        text: 'ladder test', sender: { name: 'Unknown', phone: null }
      }), false)
      await startTestServer()

      async function renderedNameField(): Promise<string> {
        const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'ladder-chat@s.whatsapp.net' })
        const sc = result.result.structuredContent
        return sc.messages[0].sender.name as string
      }

      const db = getDatabase(DEFAULT)
      const clear = (col: 'name' | 'verified_name' | 'push_name' | 'phone_number') =>
        db.prepare(`UPDATE contacts SET ${col} = NULL WHERE jid = ?`).run(senderJid)

      // 1) All four fields present → name wins.
      expect(await renderedNameField()).toBe('Address Book Name')

      // 2) Drop name → verified_name wins.
      clear('name')
      expect(await renderedNameField()).toBe('Verified Co')

      // 3) Drop verified_name → push_name wins.
      clear('verified_name')
      expect(await renderedNameField()).toBe('Push Handle')

      // 4) Drop push_name → phone wins.
      clear('push_name')
      expect(await renderedNameField()).toBe('+1110000005')

      // 5) Drop phone → Unknown_<jid> falls out.
      clear('phone_number')
      expect(await renderedNameField()).toBe(`Unknown_${senderJid}`)
    })
  })

  describe('Mention Resolution', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('resolves @Unknown mentions from contacts', async () => {
      contactOps.insert(DEFAULT, 'mentioned@s.whatsapp.net', { name: 'Mentioned User', phoneNumber: '+7777777777' })
      chatOps.insert(DEFAULT, 'mention-chat@s.whatsapp.net', 'dm', undefined, 'Mention Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'mention-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'mention-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'mention-msg', timestamp: new Date(now).toISOString(),
        text: 'Hello @Unknown_mentioned@s.whatsapp.net!',
        sender: { name: 'Sender', phone: '+123' },
        mentionedJids: ['mentioned@s.whatsapp.net']
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'mention-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('Mentioned User')
    })

    it('resolves mentions by number pattern', async () => {
      contactOps.insert(DEFAULT, '8888888888@s.whatsapp.net', { name: 'Number Contact', phoneNumber: '+8888888888' })
      chatOps.insert(DEFAULT, 'number-mention@s.whatsapp.net', 'dm', undefined, 'Number Mention')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'number-mention@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'num-mention-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'num-mention-msg', timestamp: new Date(now).toISOString(),
        text: 'Hey @8888888888!',
        sender: { name: 'Sender', phone: '+123' },
        mentionedJids: ['8888888888@s.whatsapp.net']
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'number-mention@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('Number Contact')
    })

    it('renders push_name when a mentioned contact has only push_name set', async () => {
      contactOps.insert(DEFAULT, 'push-only@s.whatsapp.net', { pushName: 'Push Only', phoneNumber: '+9990000001' })
      chatOps.insert(DEFAULT, 'push-mention@s.whatsapp.net', 'dm', undefined, 'Push Mention')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'push-mention@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'push-mention-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'push-mention-msg', timestamp: new Date(now).toISOString(),
        text: 'hi @Unknown_push-only@s.whatsapp.net',
        sender: { name: 'Sender', phone: '+123' },
        mentionedJids: ['push-only@s.whatsapp.net']
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'push-mention@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('Push Only')
    })

    it('prefers address-book name over push_name once name gets populated', async () => {
      contactOps.insert(DEFAULT, 'upgraded@s.whatsapp.net', { pushName: 'Push Stub', phoneNumber: '+9990000002' })
      contactOps.insert(DEFAULT, 'upgraded@s.whatsapp.net', { name: 'Real Name' })
      chatOps.insert(DEFAULT, 'upgraded-mention@s.whatsapp.net', 'dm', undefined, 'Upgraded Mention')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'upgraded-mention@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'upgraded-mention-msg', now, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'upgraded-mention-msg', timestamp: new Date(now).toISOString(),
        text: 'hello @Unknown_upgraded@s.whatsapp.net',
        sender: { name: 'Sender', phone: '+123' },
        mentionedJids: ['upgraded@s.whatsapp.net']
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'upgraded-mention@s.whatsapp.net' })
      const text = result.result.content[0].text as string
      expect(text).toContain('Real Name')
      expect(text).not.toContain('Push Stub')
    })
  })

  describe('Reply Resolution', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('resolves reply sender from the original message', async () => {
      contactOps.insert(DEFAULT, 'original-sender@s.whatsapp.net', { name: 'Original Sender', phoneNumber: '+4444444444' })
      chatOps.insert(DEFAULT, 'reply-chat@s.whatsapp.net', 'dm', undefined, 'Reply Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'reply-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'original-msg', now - 2000, 'original-sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'original-msg', timestamp: new Date(now - 2000).toISOString(),
        text: 'This is the original', sender: { name: 'Unknown', phone: null }
      }), false)
      messageOps.insert(DEFAULT, chat.id, 'reply-msg', now - 1000, 'replier@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'reply-msg', timestamp: new Date(now - 1000).toISOString(),
        text: 'This is a reply',
        sender: { name: 'Replier', phone: '+5555555555' },
        replyToMessageId: 'original-msg'
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'reply-chat@s.whatsapp.net' })
      expect(result.result.content[0].text).toContain('reply')
    })
  })

  describe('Malformed Message Handling', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it.each(['get_recent_messages', 'get_unread_messages', 'get_chat_history'].flatMap(tool =>
      ['missing', 'null'].map(previewShape => ({ tool, previewShape }))
    ))('returns a matching error for a $previewShape reply preview in $tool', async ({ tool, previewShape }) => {
      const jid = 'malformed-preview@s.whatsapp.net'
      chatOps.insert(DEFAULT, jid, 'dm', undefined, 'Malformed Preview')
      const chat = chatOps.getByWhatsappJid(DEFAULT, jid) as { id: number }
      const now = Date.now()
      const content = JSON.stringify({
        type: 'message', messageId: 'malformed-preview', timestamp: new Date(now).toISOString(),
        text: 'Unchanged reply body 😀', sender: { name: 'Synthetic', phone: null },
        replyTo: {
          messageId: 'absent-original', senderName: 'Quoted', senderPhone: null,
          fullText: 'Original body', ...(previewShape === 'null' ? { preview: null } : {})
        }
      })
      messageOps.insert(DEFAULT, chat.id, 'malformed-preview', now, jid, content, false)
      await startTestServer()

      const args = tool === 'get_chat_history' ? { jid } : { since: new Date(now - 1000).toISOString() }
      const response = await callMcpTool(testPort, '/mcp', tool, args, `${tool}-${previewShape}`)
      // An invalid existing preview must remain an explicit failure, not a
      // successful empty read caused by the new repair throwing during resolution.
      expect(response.result.isError).toBe(true)
      if (tool === 'get_chat_history') {
        expect(response.result.structuredContent).toMatchObject({ errorKind: 'history_read_failed', messages: [] })
      }
      expect((messageOps.getByWhatsappMessageId(DEFAULT, 'malformed-preview') as { content_json: string }).content_json)
        .toBe(content)
    })

    it('reports corrupt history instead of silently returning only the valid rows', async () => {
      chatOps.insert(DEFAULT, 'malformed-chat@s.whatsapp.net', 'dm', undefined, 'Malformed Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'malformed-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'valid-msg', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'valid-msg', timestamp: new Date(now - 1000).toISOString(),
        text: 'VALID_MESSAGE', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chat.id, 'invalid-msg', now - 500, 'sender@s.whatsapp.net', 'not valid json {{{', false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'malformed-chat@s.whatsapp.net' })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent).toMatchObject({ errorKind: 'history_read_failed', stage: 'transform', messages: [] })
    })
  })

  describe('refreshAccount', () => {
    it('allows a re-enabled account to resume serving', async () => {
      makeAccount(DEFAULT)
      await startTestServer()

      // Read before disabling the account.
      chatOps.insert(DEFAULT, 'before@s.whatsapp.net', 'dm', undefined, 'Before')
      await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Before' })

      // Disable → 503
      setMcpEnabled(DEFAULT, false)
      refreshAccount(DEFAULT)
      const disabled = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/mcp', method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      expect(disabled.status).toBe(503)

      // Re-enable → back to 200
      setMcpEnabled(DEFAULT, true)
      refreshAccount(DEFAULT)
      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Before' })
      expect(JSON.parse(result.result.content[0].text)).toHaveLength(1)
    })
  })

  describe('Structured chat-history responses', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('get_chat_history returns chat ref + chronologically-ordered structured messages with replyTo (default omits messageIds)', async () => {
      contactOps.insert(DEFAULT, 'original-sender@s.whatsapp.net', { name: 'Original Sender', phoneNumber: '+4444444444' })
      chatOps.insert(DEFAULT, 'reply-chat@s.whatsapp.net', 'dm', undefined, 'Reply Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'reply-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'orig-1', now - 3000, 'original-sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'orig-1', timestamp: new Date(now - 3000).toISOString(),
        text: 'This is the original', sender: { name: 'Unknown', phone: null }
      }), false)
      messageOps.insert(DEFAULT, chat.id, 'reply-1', now - 1000, 'replier@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'reply-1', timestamp: new Date(now - 1000).toISOString(),
        text: 'reply text',
        sender: { name: 'Replier', phone: '+5555555555' },
        replyToMessageId: 'orig-1'
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'reply-chat@s.whatsapp.net' })
      const sc = result.result.structuredContent
      expect(sc.chat.jid).toBe('reply-chat@s.whatsapp.net')
      expect(sc.chat.name).toBe('Reply Chat')
      expect(sc.chat.type).toBe('dm')
      expect(sc.messages).toHaveLength(2)
      expect('messageId' in sc.messages[0]).toBe(false)
      expect('messageId' in sc.messages[1]).toBe(false)
      expect(sc.messages[1].replyTo).toBeDefined()
      expect('messageId' in sc.messages[1].replyTo).toBe(false)
      expect(sc.messages[1].replyTo.sender.name).toBe('Original Sender')
      expect(sc.messages[1].text).not.toMatch(/\[re /)
    })

    it('get_chat_history with includeMessageIds=true surfaces messageId and replyTo.messageId', async () => {
      contactOps.insert(DEFAULT, 'original-sender@s.whatsapp.net', { name: 'Original Sender', phoneNumber: '+4444444444' })
      chatOps.insert(DEFAULT, 'reply-chat@s.whatsapp.net', 'dm', undefined, 'Reply Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'reply-chat@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chat.id, 'orig-1', now - 3000, 'original-sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'orig-1', timestamp: new Date(now - 3000).toISOString(),
        text: 'This is the original', sender: { name: 'Unknown', phone: null }
      }), false)
      messageOps.insert(DEFAULT, chat.id, 'reply-1', now - 1000, 'replier@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'reply-1', timestamp: new Date(now - 1000).toISOString(),
        text: 'reply text',
        sender: { name: 'Replier', phone: '+5555555555' },
        replyToMessageId: 'orig-1'
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'reply-chat@s.whatsapp.net', includeMessageIds: true })
      const sc = result.result.structuredContent
      expect(sc.messages).toHaveLength(2)
      expect(sc.messages[0].messageId).toBe('orig-1')
      expect(sc.messages[1].messageId).toBe('reply-1')
      expect(sc.messages[1].replyTo.messageId).toBe('orig-1')
    })

    it('get_recent_messages groups messages by chat and round-trips since (default omits messageIds)', async () => {
      chatOps.insert(DEFAULT, 'chat-a@s.whatsapp.net', 'dm', undefined, 'Chat A')
      chatOps.insert(DEFAULT, 'chat-b@s.whatsapp.net', 'dm', undefined, 'Chat B')
      const chatA = chatOps.getByWhatsappJid(DEFAULT, 'chat-a@s.whatsapp.net') as any
      const chatB = chatOps.getByWhatsappJid(DEFAULT, 'chat-b@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chatA.id, 'msg-a', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-a', timestamp: new Date(now - 1000).toISOString(),
        text: 'hello A', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chatB.id, 'msg-b', now - 500, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-b', timestamp: new Date(now - 500).toISOString(),
        text: 'hello B', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const sinceIso = new Date(now - 5000).toISOString()
      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: sinceIso, limit: 100 })
      const sc = result.result.structuredContent
      expect(sc.since).toBe(sinceIso)
      expect(sc.chats).toHaveLength(2)
      const byJid = Object.fromEntries(sc.chats.map((c: any) => [c.chat.jid, c]))
      expect(byJid['chat-a@s.whatsapp.net'].messages).toHaveLength(1)
      expect(byJid['chat-b@s.whatsapp.net'].messages).toHaveLength(1)
      expect('messageId' in byJid['chat-a@s.whatsapp.net'].messages[0]).toBe(false)
      expect('messageId' in byJid['chat-b@s.whatsapp.net'].messages[0]).toBe(false)
    })

    it('get_recent_messages with includeMessageIds=true surfaces messageId per message', async () => {
      chatOps.insert(DEFAULT, 'chat-a@s.whatsapp.net', 'dm', undefined, 'Chat A')
      chatOps.insert(DEFAULT, 'chat-b@s.whatsapp.net', 'dm', undefined, 'Chat B')
      const chatA = chatOps.getByWhatsappJid(DEFAULT, 'chat-a@s.whatsapp.net') as any
      const chatB = chatOps.getByWhatsappJid(DEFAULT, 'chat-b@s.whatsapp.net') as any
      const now = Date.now()
      messageOps.insert(DEFAULT, chatA.id, 'msg-a', now - 1000, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-a', timestamp: new Date(now - 1000).toISOString(),
        text: 'hello A', sender: { name: 'Sender', phone: '+123' }
      }), false)
      messageOps.insert(DEFAULT, chatB.id, 'msg-b', now - 500, 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'msg-b', timestamp: new Date(now - 500).toISOString(),
        text: 'hello B', sender: { name: 'Sender', phone: '+123' }
      }), false)
      await startTestServer()

      const sinceIso = new Date(now - 5000).toISOString()
      const result = await callMcpTool(testPort, '/mcp', 'get_recent_messages', { since: sinceIso, limit: 100, includeMessageIds: true })
      const sc = result.result.structuredContent
      const byJid = Object.fromEntries(sc.chats.map((c: any) => [c.chat.jid, c]))
      expect(byJid['chat-a@s.whatsapp.net'].messages.map((m: any) => m.messageId)).toEqual(['msg-a'])
      expect(byJid['chat-b@s.whatsapp.net'].messages.map((m: any) => m.messageId)).toEqual(['msg-b'])
    })

    it('get_unread_messages echoes the server-resolved since', async () => {
      const lastCheck = new Date(Date.now() - 5 * 60 * 1000).toISOString()
      settingOps.set(DEFAULT, 'last_unread_check', lastCheck)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', {})
      expect(result.result.structuredContent.since).toBe(lastCheck)
      expect(Array.isArray(result.result.structuredContent.chats)).toBe(true)
    })

    it('get_chat_history returns empty messages and (no messages) text for empty chats', async () => {
      chatOps.insert(DEFAULT, 'empty-structured@s.whatsapp.net', 'dm', undefined, 'Empty Structured')
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'empty-structured@s.whatsapp.net' })
      expect(result.result.content[0].text).toBe('(no messages)')
      expect(result.result.structuredContent.messages).toEqual([])
      expect(result.result.structuredContent.chat.jid).toBe('empty-structured@s.whatsapp.net')
    })

    it('get_unread_messages returns (no unread messages) text and empty structured chats when nothing matches', async () => {
      const lastCheck = new Date(Date.now() - 5 * 60 * 1000).toISOString()
      settingOps.set(DEFAULT, 'last_unread_check', lastCheck)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_unread_messages', {})
      expect(result.result.content[0].text).toBe('(no unread messages)')
      expect(result.result.structuredContent.chats).toEqual([])
      expect(result.result.structuredContent.since).toBe(lastCheck)
    })

    it('get_chat_history early error for unknown JID still returns structuredContent with empty messages', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'missing@s.whatsapp.net' })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Chat not found')
      expect(result.result.structuredContent).toBeDefined()
      expect(result.result.structuredContent.messages).toEqual([])
      expect(result.result.structuredContent.chat.jid).toBe('missing@s.whatsapp.net')
      expect(result.result.structuredContent.chat.name).toBe('missing@s.whatsapp.net')
      expect(result.result.structuredContent.chat.type).toBe('unknown')
    })

    it('get_chat_history early error for disabled chat still returns structuredContent with empty messages', async () => {
      chatOps.insert(DEFAULT, 'disabled-structured@s.whatsapp.net', 'dm', undefined, 'Disabled Structured')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'disabled-structured@s.whatsapp.net') as any
      chatOps.updateEnabled(DEFAULT, chat.id, false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: 'disabled-structured@s.whatsapp.net' })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('Chat is disabled')
      expect(result.result.structuredContent).toBeDefined()
      expect(result.result.structuredContent.messages).toEqual([])
      expect(result.result.structuredContent.chat.jid).toBe('disabled-structured@s.whatsapp.net')
      expect(result.result.structuredContent.chat.type).toBe('unknown')
    })
  })

  describe('Structured search_chats responses', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('returns structuredContent with the input query and a results array that round-trips with the text JSON', async () => {
      chatOps.insert(DEFAULT, 'alice@s.whatsapp.net', 'dm', undefined, 'Alice Smith')
      chatOps.insert(DEFAULT, 'carol@s.whatsapp.net', 'dm', undefined, 'Carol Alice')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'Alice' })
      const sc = result.result.structuredContent
      expect(sc.query).toBe('Alice')
      expect(Array.isArray(sc.results)).toBe(true)
      expect(sc.results.length).toBeGreaterThan(0)
      const fromText = JSON.parse(result.result.content[0].text)
      expect(sc.results).toEqual(fromText)
      for (const entry of sc.results) {
        expect(typeof entry.jid).toBe('string')
        expect(typeof entry.name).toBe('string')
        expect(typeof entry.type).toBe('string')
        expect(typeof entry.rank).toBe('number')
        expect(['name', 'contact', 'phone']).toContain(entry.matchedVia)
      }
    })

    it('empty result keeps text === "[]" and structured results: []', async () => {
      chatOps.insert(DEFAULT, 'test@s.whatsapp.net', 'dm', undefined, 'Test Chat')
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'nonexistent' })
      expect(result.result.content[0].text).toBe('[]')
      expect(result.result.structuredContent.query).toBe('nonexistent')
      expect(result.result.structuredContent.results).toEqual([])
    })
  })

  describe('Structured send_message responses', () => {
    beforeEach(() => { makeAccount(DEFAULT) })

    it('success path returns ok:true with messageId surfaced from baileys result', async () => {
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({
          key: { id: 'BAE5F00DBAR42', remoteJid: 'recipient@s.whatsapp.net', fromMe: true },
          messageTimestamp: 1735689600
        })
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[0].text).toBe('Message sent to recipient@s.whatsapp.net')
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.jid).toBe('recipient@s.whatsapp.net')
      expect(sc.messageId).toBe('BAE5F00DBAR42')
      expect(sc.timestamp).toBe(new Date(1735689600 * 1000).toISOString())
      expect(sc.attachment).toBeUndefined()
    })

    it('success path omits timestamp when baileys returns nothing', async () => {
      const socket = { sendMessage: vi.fn().mockResolvedValue({ key: { id: 'X1' } }) }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'r@s.whatsapp.net', text: 'hi'
      })
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.messageId).toBe('X1')
      expect(sc.timestamp).toBeUndefined()
    })

    it('success path converts a Long messageTimestamp via toNumber()', async () => {
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({
          key: { id: 'L1' },
          messageTimestamp: { toNumber: () => 1700000000 }
        })
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'r@s.whatsapp.net', text: 'hi'
      })
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.timestamp).toBe(new Date(1700000000 * 1000).toISOString())
    })

    it('not-connected returns ok:false with errorKind=not_connected and unchanged text', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toBe('WhatsApp is not connected')
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.jid).toBe('recipient@s.whatsapp.net')
      expect(sc.errorKind).toBe('not_connected')
      expect(sc.error).toBe('WhatsApp is not connected')
    })

    it('attachment-not-found returns ok:false with errorKind=attachment_not_found', async () => {
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello', attachmentPath: '/nonexistent/file.jpg'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toBe('Attachment file not found: /nonexistent/file.jpg')
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.errorKind).toBe('attachment_not_found')
      expect(sc.jid).toBe('recipient@s.whatsapp.net')
    })

    it('send failure returns ok:false with errorKind=send_failed', async () => {
      const socket = { sendMessage: vi.fn().mockRejectedValue(new Error('Network error')) }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'Hello'
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toBe('Failed to send message: Network error')
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.errorKind).toBe('send_failed')
      expect(sc.error).toBe('Failed to send message: Network error')
    })

    it('image attachment surfaces filename and kind=image in structuredContent', async () => {
      const tmpFile = require('path').join(testDir, 'pic.png')
      fs.writeFileSync(tmpFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const socket = {
        sendMessage: vi.fn().mockResolvedValue({ key: { id: 'IMG1' }, messageTimestamp: 1700000001 })
      }
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'recipient@s.whatsapp.net', text: 'caption', attachmentPath: tmpFile
      })
      expect(result.result.isError).toBeFalsy()
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.attachment).toBeDefined()
      expect(sc.attachment.kind).toBe('image')
      expect(sc.attachment.filename).toBe('pic.png')
    })
  })

  describe('react_to_message Tool', () => {
    const DM_JID = '15550001111@s.whatsapp.net'
    const GROUP_JID = 'react-group@g.us'
    const OTHER_SENDER = '15559998888@s.whatsapp.net'
    const OWN_JID = '19990001234@s.whatsapp.net'
    let dmChatId: number
    let groupChatId: number

    function insertMsg(chatId: number, messageId: string, senderJid: string, isFromMe: boolean, text: string) {
      const ts = Date.now() - 5000
      messageOps.insert(DEFAULT, chatId, messageId, ts, senderJid, JSON.stringify({
        type: 'message', messageId, timestamp: new Date(ts).toISOString(), text,
        sender: isFromMe ? { name: '(me)', phone: null } : { name: 'Other', phone: '+15559998888' },
        isFromMe
      }), false)
    }

    function connectedSocket(overrides: Record<string, any> = {}) {
      const socket = {
        user: { id: '19990001234:7@s.whatsapp.net' },
        sendMessage: vi.fn().mockResolvedValue({}),
        sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
        ...overrides
      }
      setManager(DEFAULT, { socket } as any)
      return socket
    }

    beforeEach(() => {
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, DM_JID, 'dm', undefined, 'DM Chat')
      chatOps.insert(DEFAULT, GROUP_JID, 'group', undefined, 'Group Chat')
      dmChatId = (chatOps.getByWhatsappJid(DEFAULT, DM_JID) as any).id
      groupChatId = (chatOps.getByWhatsappJid(DEFAULT, GROUP_JID) as any).id
      insertMsg(dmChatId, 'dm-other', DM_JID, false, 'dm from other')
      insertMsg(dmChatId, 'dm-own', OWN_JID, true, 'dm from me')
      insertMsg(groupChatId, 'grp-other', OTHER_SENDER, false, 'group from other')
      insertMsg(groupChatId, 'grp-own', OWN_JID, true, 'group from me')
    })

    it('reacting to another participant in a group sends a key with participant and fromMe:false', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: GROUP_JID, messageId: 'grp-other', emoji: '👍' })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[0].text).toBe(`Reacted 👍 to message grp-other in ${GROUP_JID}`)
      expect(socket.sendMessage).toHaveBeenCalledTimes(1)
      expect(socket.sendMessage).toHaveBeenCalledWith(GROUP_JID, {
        react: { text: '👍', key: { remoteJid: GROUP_JID, id: 'grp-other', fromMe: false, participant: OTHER_SENDER } }
      })
      expect(result.result.structuredContent).toEqual({ ok: true, jid: GROUP_JID, messageId: 'grp-other', emoji: '👍', removed: false })
    })

    it('reacting in a DM sends a key without participant', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '❤️' })
      expect(result.result.isError).toBeFalsy()
      const sent = socket.sendMessage.mock.calls[0]
      expect(sent[0]).toBe(DM_JID)
      expect(sent[1].react.text).toBe('❤️')
      expect(sent[1].react.key).toEqual({ remoteJid: DM_JID, id: 'dm-other', fromMe: false })
      expect('participant' in sent[1].react.key).toBe(false)
    })

    it('reacting to an own message sets fromMe:true and no participant, even in a group', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: GROUP_JID, messageId: 'grp-own', emoji: '🔥' })
      expect(result.result.isError).toBeFalsy()
      const key = socket.sendMessage.mock.calls[0][1].react.key
      expect(key).toEqual({ remoteJid: GROUP_JID, id: 'grp-own', fromMe: true })
      expect('participant' in key).toBe(false)
    })

    it('re-sets presence to unavailable after a successful react', async () => {
      const socket = connectedSocket()
      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      expect(socket.sendPresenceUpdate).toHaveBeenCalledTimes(1)
      expect(socket.sendPresenceUpdate).toHaveBeenCalledWith('unavailable')
    })

    it('mirrors the reaction locally so get_chat_history shows it as (me) without any incoming event', async () => {
      connectedSocket()
      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })

      const rows = reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])
      expect(rows).toHaveLength(1)
      expect(rows[0].reactor_jid).toBe(OWN_JID)
      expect(rows[0].is_from_me).toBe(1)
      expect(rows[0].chat_id).toBe(dmChatId)
      expect(rows[0].emoji).toBe('👍')

      const history = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: DM_JID })
      expect(history.result.content[0].text).toContain('dm from other [reactions: 👍 (me)]')
      const reacted = history.result.structuredContent.messages.find((m: any) => m.text === 'dm from other')
      expect(reacted.reactions).toHaveLength(1)
      expect(reacted.reactions[0].emoji).toBe('👍')
      expect(reacted.reactions[0].sender).toEqual({ name: '(me)', phone: null, isMe: true })
    })

    it('mirrors the reaction with meIdentity when configured', async () => {
      settingOps.set(DEFAULT, 'user_display_name', 'Me')
      settingOps.set(DEFAULT, 'user_phone', '+19990001234')
      connectedSocket()
      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      const history = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: DM_JID })
      expect(history.result.content[0].text).toContain('dm from other [reactions: 👍 Me:+19990001234]')
    })

    it('a second react by the caller replaces the previous local reaction (exactly one row)', async () => {
      connectedSocket()
      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '😂' })
      const rows = reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])
      expect(rows).toHaveLength(1)
      expect(rows[0].emoji).toBe('😂')
    })

    it('empty emoji sends an empty react, removes the local row, and returns removed:true', async () => {
      const socket = connectedSocket()
      reactionOps.upsert(DEFAULT, { targetMessageId: 'dm-other', chatId: dmChatId, reactorJid: OWN_JID, emoji: '👍', isFromMe: true, timestamp: Date.now() - 1000 })
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '' })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[0].text).toBe(`Removed reaction from message dm-other in ${DM_JID}`)
      expect(socket.sendMessage).toHaveBeenCalledWith(DM_JID, {
        react: { text: '', key: { remoteJid: DM_JID, id: 'dm-other', fromMe: false } }
      })
      expect(result.result.structuredContent).toEqual({ ok: true, jid: DM_JID, messageId: 'dm-other', emoji: '', removed: true })
      expect(reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])).toHaveLength(0)
    })

    it('falls back to reactor "me" when the socket has no user id', async () => {
      connectedSocket({ user: undefined })
      await startTestServer()

      await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      const rows = reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])
      expect(rows).toHaveLength(1)
      expect(rows[0].reactor_jid).toBe('me')
      expect(rows[0].is_from_me).toBe(1)
    })

    it('returns chat_not_found for an unknown jid without calling sendMessage', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: 'nobody@s.whatsapp.net', messageId: 'dm-other', emoji: '👍' })
      expect(result.result.isError).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.errorKind).toBe('chat_not_found')
      expect(sc.jid).toBe('nobody@s.whatsapp.net')
      expect(sc.messageId).toBe('dm-other')
      expect(sc.error).toBe(result.result.content[0].text)
      expect(socket.sendMessage).not.toHaveBeenCalled()
    })

    it('returns message_not_found for an unknown message id without calling sendMessage', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'does-not-exist', emoji: '👍' })
      expect(result.result.isError).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.errorKind).toBe('message_not_found')
      expect(socket.sendMessage).not.toHaveBeenCalled()
    })

    it('returns message_not_found when the message belongs to a different chat', async () => {
      const socket = connectedSocket()
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'grp-other', emoji: '👍' })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent.errorKind).toBe('message_not_found')
      expect(socket.sendMessage).not.toHaveBeenCalled()
    })

    it('checks chat and message before connection: not_connected only when both exist', async () => {
      await startTestServer()

      const missingChat = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: 'nobody@s.whatsapp.net', messageId: 'dm-other', emoji: '👍' })
      expect(missingChat.result.structuredContent.errorKind).toBe('chat_not_found')

      const missingMsg = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'nope', emoji: '👍' })
      expect(missingMsg.result.structuredContent.errorKind).toBe('message_not_found')

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toBe('WhatsApp is not connected')
      const sc = result.result.structuredContent
      expect(sc).toEqual({ ok: false, jid: DM_JID, messageId: 'dm-other', error: 'WhatsApp is not connected', errorKind: 'not_connected' })
      expect(reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])).toHaveLength(0)
    })

    it('returns send_failed when sendMessage throws and does not mirror locally', async () => {
      connectedSocket({ sendMessage: vi.fn().mockRejectedValue(new Error('Network error')) })
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      expect(result.result.isError).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(false)
      expect(sc.errorKind).toBe('send_failed')
      expect(sc.error).toBe('Failed to send reaction: Network error')
      expect(result.result.content[0].text).toBe('Failed to send reaction: Network error')
      expect(reactionOps.getByTargetMessageIds(DEFAULT, ['dm-other'])).toHaveLength(0)
    })

    it('structuredContent validates against reactToMessageOutputShape on success and failure', async () => {
      const schema = z.object(reactToMessageOutputShape)
      connectedSocket()
      await startTestServer()

      const ok = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'dm-other', emoji: '👍' })
      expect(schema.safeParse(ok.result.structuredContent).success).toBe(true)
      const fail = await callMcpTool(testPort, '/mcp', 'react_to_message', { jid: DM_JID, messageId: 'nope', emoji: '👍' })
      expect(schema.safeParse(fail.result.structuredContent).success).toBe(true)
    })

    it('includeMessageIds descriptions point at react_to_message instead of "not actionable"', async () => {
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/mcp', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
      const dataMatch = response.body.match(/data: (.+)\n/)
      const tools = (dataMatch ? JSON.parse(dataMatch[1]) : JSON.parse(response.body)).result.tools
      const names = tools.map((t: any) => t.name)
      expect(names).toContain('react_to_message')
      for (const name of ['get_chat_history', 'get_recent_messages', 'get_unread_messages']) {
        const desc = tools.find((t: any) => t.name === name).inputSchema.properties.includeMessageIds.description
        expect(desc).not.toContain('not actionable')
        expect(desc).toContain('react_to_message')
      }
      const react = tools.find((t: any) => t.name === 'react_to_message')
      expect(react.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true })
    })
  })

  describe('/media HTTP endpoint', () => {
    const PATH = require('path')

    function insertMediaMessage(
      slug: string, chatJid: string, msgId: string, kind: string, payload: Record<string, unknown>
    ): void {
      chatOps.insert(slug, chatJid, 'dm', undefined, 'Test Chat')
      const chat = chatOps.getByWhatsappJid(slug, chatJid) as any
      messageOps.insert(slug, chat.id, msgId, Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: msgId, timestamp: new Date().toISOString(),
        sender: { name: 'Sender', phone: '+123' },
        message: { [`${kind}Message`]: payload }
      }), true)
    }

    function writeCachedFile(slug: string, msgId: string, filename: string, contents: Buffer | string): string {
      const dir = PATH.join(accountDir(slug), 'attachments', msgId)
      fs.mkdirSync(dir, { recursive: true })
      const filepath = PATH.join(dir, filename)
      fs.writeFileSync(filepath, contents)
      return filepath
    }

    function rawGet(port: number, path: string, method: string = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path, method }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        const deadline = setTimeout(() => req.destroy(new Error('HTTP request exceeded 2 second deadline')), 2000)
    req.on('close', () => clearTimeout(deadline))
    req.on('error', reject)
        req.end()
      })
    }

    beforeEach(() => {
      makeAccount(DEFAULT)
      mockDownloadMediaMessage.mockClear()
      setMaxInlineToolBytesForTesting(null)
    })

    afterEach(() => {
      setMaxInlineToolBytesForTesting(null)
    })

    it('streams a cached image with correct headers and bytes', async () => {
      const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      insertMediaMessage(DEFAULT, 'imgchat@s.whatsapp.net', 'IMG1', 'image',
        { mimetype: 'image/png', fileLength: imgBytes.length })
      writeCachedFile(DEFAULT, 'IMG1', 'image_IMG1.png', imgBytes)
      await startTestServer()

      const r = await rawGet(testPort, '/media/default/IMG1')
      expect(r.status).toBe(200)
      expect(r.headers['content-type']).toBe('image/png')
      expect(r.headers['content-length']).toBe(String(imgBytes.length))
      expect(r.headers['cache-control']).toBe('private, max-age=3600')
      expect(r.headers['content-disposition']).toContain('image_IMG1.png')
      expect(r.body.equals(imgBytes)).toBe(true)
      expect(mockDownloadMediaMessage).not.toHaveBeenCalled()
    })

    it('lazily downloads a voice note on first request and serves from cache on the second', async () => {
      insertMediaMessage(DEFAULT, 'voicechat@s.whatsapp.net', 'VOICE1', 'audio',
        { mimetype: 'audio/ogg; codecs=opus', seconds: 12, ptt: true, fileLength: 16 })
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      mockDownloadMediaMessage.mockResolvedValueOnce(Buffer.from('voice-note-bytes'))
      await startTestServer()

      const r1 = await rawGet(testPort, '/media/default/VOICE1')
      expect(r1.status).toBe(200)
      expect(r1.headers['content-type']).toBe('audio/ogg; codecs=opus')
      expect(r1.body.toString()).toBe('voice-note-bytes')
      expect(mockDownloadMediaMessage).toHaveBeenCalledTimes(1)

      const r2 = await rawGet(testPort, '/media/default/VOICE1')
      expect(r2.status).toBe(200)
      expect(r2.body.toString()).toBe('voice-note-bytes')
      expect(mockDownloadMediaMessage).toHaveBeenCalledTimes(1)
    })

    it('streams a sticker (verifies stickerMessage path)', async () => {
      const stickerBytes = Buffer.from('webp-sticker')
      insertMediaMessage(DEFAULT, 'stickerchat@s.whatsapp.net', 'STK1', 'sticker',
        { mimetype: 'image/webp', fileLength: stickerBytes.length })
      writeCachedFile(DEFAULT, 'STK1', 'sticker_STK1.webp', stickerBytes)
      await startTestServer()

      const r = await rawGet(testPort, '/media/default/STK1')
      expect(r.status).toBe(200)
      expect(r.headers['content-type']).toBe('image/webp')
      expect(r.body.equals(stickerBytes)).toBe(true)
    })

    it('returns 400 for a messageId containing path-traversal characters', async () => {
      await startTestServer()
      const r1 = await rawGet(testPort, '/media/default/..')
      expect(r1.status).toBe(400)
      const r2 = await rawGet(testPort, '/media/default/foo%2Fbar')
      expect(r2.status).toBe(400)
    })

    it('returns 404 for unknown slug', async () => {
      await startTestServer()
      const r = await rawGet(testPort, '/media/ghost/MSG1')
      expect(r.status).toBe(404)
      expect(JSON.parse(r.body.toString()).error).toMatch(/Unknown account: ghost/)
    })

    it('returns 404 for unknown messageId', async () => {
      await startTestServer()
      const r = await rawGet(testPort, '/media/default/NOPE')
      expect(r.status).toBe(404)
      expect(JSON.parse(r.body.toString()).error).toMatch(/not found/i)
    })

    it('returns 415 for a text-only message', async () => {
      chatOps.insert(DEFAULT, 'text@s.whatsapp.net', 'dm', undefined, 'Text Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'text@s.whatsapp.net') as any
      messageOps.insert(DEFAULT, chat.id, 'TXT1', Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'TXT1', text: 'just text'
      }), false)
      await startTestServer()

      const r = await rawGet(testPort, '/media/default/TXT1')
      expect(r.status).toBe(415)
    })

    it('returns 503 when the socket is missing and the file is not cached', async () => {
      insertMediaMessage(DEFAULT, 'nocache@s.whatsapp.net', 'NC1', 'image', { mimetype: 'image/png' })
      await startTestServer()
      const r = await rawGet(testPort, '/media/default/NC1')
      expect(r.status).toBe(503)
      expect(JSON.parse(r.body.toString()).error).toMatch(/not connected/i)
    })

    it('returns 405 for POST /media/...', async () => {
      await startTestServer()
      const r = await rawGet(testPort, '/media/default/X1', 'POST')
      expect(r.status).toBe(405)
      expect(r.headers['allow']).toContain('GET')
    })

    it('HEAD returns the same headers as GET with no body', async () => {
      const bytes = Buffer.from('cached-png-bytes')
      insertMediaMessage(DEFAULT, 'head@s.whatsapp.net', 'HEAD1', 'image',
        { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'HEAD1', 'image_HEAD1.png', bytes)
      await startTestServer()

      const r = await rawGet(testPort, '/media/default/HEAD1', 'HEAD')
      expect(r.status).toBe(200)
      expect(r.headers['content-type']).toBe('image/png')
      expect(r.headers['content-length']).toBe(String(bytes.length))
      expect(r.body.length).toBe(0)
    })

    it('returns 502 when Baileys download throws', async () => {
      insertMediaMessage(DEFAULT, 'bad@s.whatsapp.net', 'BAD1', 'image', { mimetype: 'image/png' })
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      mockDownloadMediaMessage.mockRejectedValueOnce(new Error('boom'))
      await startTestServer()

      const r = await rawGet(testPort, '/media/default/BAD1')
      expect(r.status).toBe(502)
      expect(JSON.parse(r.body.toString()).error).toMatch(/boom/)
    })
  })

  describe('get_message_media MCP tool', () => {
    const PATH = require('path')

    function insertMediaMessage(
      slug: string, chatJid: string, msgId: string, kind: string, payload: Record<string, unknown>
    ): void {
      chatOps.insert(slug, chatJid, 'dm', undefined, 'Test Chat')
      const chat = chatOps.getByWhatsappJid(slug, chatJid) as any
      messageOps.insert(slug, chat.id, msgId, Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: msgId, timestamp: new Date().toISOString(),
        sender: { name: 'Sender', phone: '+123' },
        message: { [`${kind}Message`]: payload }
      }), true)
    }

    function writeCachedFile(slug: string, msgId: string, filename: string, contents: Buffer | string): void {
      const dir = PATH.join(accountDir(slug), 'attachments', msgId)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(PATH.join(dir, filename), contents)
    }

    beforeEach(() => {
      makeAccount(DEFAULT)
      mockDownloadMediaMessage.mockClear()
      setMaxInlineToolBytesForTesting(null)
    })

    afterEach(() => {
      setMaxInlineToolBytesForTesting(null)
    })

    it('returns an image content block for an image', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
      insertMediaMessage(DEFAULT, 'imgchat@s.whatsapp.net', 'IMG1', 'image',
        { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'IMG1', 'image_IMG1.png', bytes)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'IMG1' })
      expect(result.result.isError).toBeFalsy()
      const content = result.result.content
      expect(content[0].type).toBe('text')
      expect(content[1].type).toBe('image')
      expect(content[1].mimeType).toBe('image/png')
      expect(Buffer.from(content[1].data, 'base64').equals(bytes)).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.kind).toBe('image')
      expect(sc.returnedAs).toBe('inline')
      expect(sc.url).toMatch(/\/media\/default\/IMG1$/)
    })

    it('returns an audio content block for a voice note', async () => {
      const bytes = Buffer.from('ogg-voice')
      insertMediaMessage(DEFAULT, 'voicechat@s.whatsapp.net', 'VC1', 'audio',
        { mimetype: 'audio/ogg; codecs=opus', seconds: 8, ptt: true, fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'VC1', 'voice_VC1.ogg', bytes)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'VC1' })
      expect(result.result.isError).toBeFalsy()
      expect(result.result.content[1].type).toBe('audio')
      expect(result.result.content[1].mimeType).toBe('audio/ogg; codecs=opus')
      const sc = result.result.structuredContent
      expect(sc.kind).toBe('voice')
      expect(sc.durationSeconds).toBe(8)
    })

    it('returns an image content block for a sticker', async () => {
      const bytes = Buffer.from('sticker-webp')
      insertMediaMessage(DEFAULT, 'stickerchat@s.whatsapp.net', 'ST1', 'sticker',
        { mimetype: 'image/webp', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'ST1', 'sticker_ST1.webp', bytes)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'ST1' })
      const block = result.result.content[1]
      expect(block.type).toBe('image')
      expect(block.mimeType).toBe('image/webp')
      expect(block.data).toBeDefined()
      expect(Buffer.from(block.data, 'base64').equals(bytes)).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.kind).toBe('sticker')
      expect(sc.mimeType).toBe('image/webp')
      expect(sc.returnedAs).toBe('inline')
    })

    it('returns a file path (no base64) when the file exceeds the inline cap in auto mode', async () => {
      const bytes = Buffer.alloc(2048, 0xaa)
      insertMediaMessage(DEFAULT, 'bigchat@s.whatsapp.net', 'BIG1', 'image',
        { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'BIG1', 'image_BIG1.png', bytes)
      setMaxInlineToolBytesForTesting(1024)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'BIG1' })
      expect(result.result.isError).toBeFalsy()
      const content = result.result.content
      expect(content).toHaveLength(2)
      expect(content[0].type).toBe('text')
      expect(content[1].type).toBe('resource_link')
      expect(content[1].uri).toMatch(/^file:\/\//)
      expect(content[1].uri).toMatch(/image_BIG1\.png$/)
      expect(content[1].mimeType).toBe('image/png')
      // No inline base64 blob anywhere in the response.
      for (const block of content) {
        expect(block.data).toBeUndefined()
        if (block.resource) expect(block.resource.blob).toBeUndefined()
      }
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.returnedAs).toBe('file')
      expect(sc.path).toMatch(/image_BIG1\.png$/)
      expect(PATH.isAbsolute(sc.path)).toBe(true)
      // `url` (the loopback /media route) is still carried for HTTP-capable hosts.
      expect(sc.url).toMatch(/\/media\/default\/BIG1$/)
    })

    it('errorKind=message_not_found for an unknown messageId', async () => {
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'NOPE' })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent.errorKind).toBe('message_not_found')
    })

    it('errorKind=no_media for a text-only message', async () => {
      chatOps.insert(DEFAULT, 'txt@s.whatsapp.net', 'dm', undefined, 'Text Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'txt@s.whatsapp.net') as any
      messageOps.insert(DEFAULT, chat.id, 'T1', Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'T1', text: 'hi'
      }), false)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'T1' })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent.errorKind).toBe('no_media')
    })

    it('errorKind=not_connected when socket is missing and file is not cached', async () => {
      insertMediaMessage(DEFAULT, 'nc@s.whatsapp.net', 'NC1', 'image', { mimetype: 'image/png' })
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'NC1' })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent.errorKind).toBe('not_connected')
    })

    it('errorKind=download_failed when Baileys download throws', async () => {
      insertMediaMessage(DEFAULT, 'fail@s.whatsapp.net', 'F1', 'image', { mimetype: 'image/png' })
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      mockDownloadMediaMessage.mockRejectedValueOnce(new Error('network down'))
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'F1' })
      expect(result.result.isError).toBe(true)
      const sc = result.result.structuredContent
      expect(sc.errorKind).toBe('download_failed')
      expect(sc.error).toMatch(/network down/)
    })

    it('output:"file" returns a path (no base64) even when the file is within the inline cap', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
      insertMediaMessage(DEFAULT, 'filechat@s.whatsapp.net', 'FILE1', 'image', { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'FILE1', 'image_FILE1.png', bytes)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'FILE1', output: 'file' })
      expect(result.result.isError).toBeFalsy()
      const content = result.result.content
      expect(content).toHaveLength(2)
      expect(content[0].type).toBe('text')
      expect(content[1].type).toBe('resource_link')
      expect(content[1].uri).toMatch(/^file:\/\//)
      expect(content[1].uri).toMatch(/image_FILE1\.png$/)
      for (const block of content) {
        expect(block.data).toBeUndefined()
        if (block.resource) expect(block.resource.blob).toBeUndefined()
      }
      const sc = result.result.structuredContent
      expect(sc.returnedAs).toBe('file')
      expect(PATH.isAbsolute(sc.path)).toBe(true)
      expect(sc.path).toMatch(/image_FILE1\.png$/)
      expect(fs.readFileSync(sc.path).equals(bytes)).toBe(true)
    })

    it('output:"inline" forces inline bytes even when the file exceeds the inline cap', async () => {
      const bytes = Buffer.alloc(2048, 0xcd)
      insertMediaMessage(DEFAULT, 'inlinechat@s.whatsapp.net', 'INL1', 'image', { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'INL1', 'image_INL1.png', bytes)
      setMaxInlineToolBytesForTesting(1024)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'INL1', output: 'inline' })
      expect(result.result.isError).toBeFalsy()
      const content = result.result.content
      expect(content[1].type).toBe('image')
      expect(content[1].data).toBe(bytes.toString('base64'))
      expect(result.result.structuredContent.returnedAs).toBe('inline')
      expect(result.result.structuredContent.path).toBeUndefined()
    })

    it('maxInlineBytes per-call override upgrades an otherwise-inline file to a path', async () => {
      const bytes = Buffer.alloc(2048, 0xee)
      insertMediaMessage(DEFAULT, 'capchat@s.whatsapp.net', 'CAP1', 'image', { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'CAP1', 'image_CAP1.png', bytes)
      // Global cap is the default (25MB) so without the override this would inline.
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'CAP1', maxInlineBytes: 1024 })
      expect(result.result.isError).toBeFalsy()
      const sc = result.result.structuredContent
      expect(sc.returnedAs).toBe('file')
      expect(sc.path).toMatch(/image_CAP1\.png$/)
      // The same call without the override inlines (auto under the global cap).
      const inlineResult = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'CAP1' })
      expect(inlineResult.result.structuredContent.returnedAs).toBe('inline')
    })

    it('output:"file" is idempotent — repeated calls reuse the same on-disk path', async () => {
      const bytes = Buffer.from('idempotent-bytes')
      insertMediaMessage(DEFAULT, 'idemchat@s.whatsapp.net', 'IDEM1', 'image', { mimetype: 'image/png', fileLength: bytes.length })
      writeCachedFile(DEFAULT, 'IDEM1', 'image_IDEM1.png', bytes)
      await startTestServer()

      const r1 = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'IDEM1', output: 'file' })
      const r2 = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'IDEM1', output: 'file' })
      expect(r1.result.structuredContent.path).toBe(r2.result.structuredContent.path)
    })
  })

  describe('isValidMessageId — path-segment sanitization', () => {
    it('accepts plain alphanumerics and the filename-safe separators', () => {
      expect(isValidMessageId('IMG1')).toBe(true)
      expect(isValidMessageId('3EB0C767D26B8A3F7A')).toBe(true)
      expect(isValidMessageId('E2E-TOOL-1')).toBe(true)
      expect(isValidMessageId('a_b')).toBe(true)
    })

    it('rejects traversal sequences, absolute paths and separators', () => {
      expect(isValidMessageId('..')).toBe(false)
      expect(isValidMessageId('../etc')).toBe(false)
      expect(isValidMessageId('/etc/passwd')).toBe(false)
      expect(isValidMessageId('a/b')).toBe(false)
      expect(isValidMessageId('a\\b')).toBe(false)
      expect(isValidMessageId('a.b')).toBe(false)
      expect(isValidMessageId('a\0b')).toBe(false)
    })

    it('rejects empty, over-length and other non-alphanumeric values', () => {
      expect(isValidMessageId('')).toBe(false)
      expect(isValidMessageId('a'.repeat(257))).toBe(false)
      expect(isValidMessageId('a+b')).toBe(false)
      expect(isValidMessageId('a b')).toBe(false)
      expect(isValidMessageId('a%2eb')).toBe(false)
      expect(isValidMessageId('a:b')).toBe(false)
    })
  })

  describe('deriveExtension — mime → file extension', () => {
    it('maps opus voice notes (with codec params) to ogg', () => {
      expect(deriveExtension('audio/ogg; codecs=opus')).toBe('ogg')
    })

    it('maps common image/audio/video/document mime types', () => {
      expect(deriveExtension('image/jpeg')).toBe('jpg')
      expect(deriveExtension('image/png')).toBe('png')
      expect(deriveExtension('audio/mpeg')).toBe('mp3')
      expect(deriveExtension('video/mp4')).toBe('mp4')
      expect(deriveExtension('application/pdf')).toBe('pdf')
    })

    it('falls back to bin for unknown or empty mime types', () => {
      expect(deriveExtension('application/x-unknown')).toBe('bin')
      expect(deriveExtension('')).toBe('bin')
    })
  })

  // --- Verifier-added end-to-end tests (Wave 1 cross-task contract checks) ---
  // Bridges ingestion (MessageTransformer.processMessage) with resolution
  // (/media HTTP route and get_message_media tool) to confirm that protobuf
  // `bytes` fields (mediaKey, fileSha256) survive SQLite TEXT round-trip and
  // that resolveMedia finds the payload under `content_json.rawMessage` -
  // the persistence layout ingestion actually produces.
  describe('Wave 1 ingestion <-> resolveMedia contract (verifier)', () => {
    function rawGetV(port: number, p: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        const deadline = setTimeout(() => req.destroy(new Error('HTTP request exceeded 2 second deadline')), 2000)
    req.on('close', () => clearTimeout(deadline))
    req.on('error', reject)
        req.end()
      })
    }

    it('round-trips an ingested image through /media with mediaKey decoded back to Buffer', async () => {
      const { MessageTransformer } = await import('./message-transformer')
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, 'e2e@s.whatsapp.net', 'dm', undefined, 'E2E Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'e2e@s.whatsapp.net') as any
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)

      const mediaKeyBytes = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])
      const fileSha = Buffer.from('the-quick-brown-fox-jumps!!')
      const baileysMsg = {
        key: { id: 'E2E-IMG-1', remoteJid: 'e2e@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: {
          imageMessage: {
            mimetype: 'image/png', filename: 'e2e.png', fileLength: 10 * 1024 * 1024,
            mediaKey: mediaKeyBytes, fileSha256: fileSha,
            url: 'https://mmg.whatsapp.net/m/v/t62/e2e.enc', directPath: '/v/t62/e2e.enc'
          }
        }
      }
      await new (MessageTransformer as any)(DEFAULT, {} as any).processMessage(baileysMsg, chat.id)

      const stored = messageOps.getByWhatsappMessageId(DEFAULT, 'E2E-IMG-1') as any
      const parsed = JSON.parse(stored.content_json)
      expect(parsed.rawMessage?.imageMessage).toBeDefined()
      expect(parsed.message).toBeUndefined()
      expect(stored.has_attachment).toBe(1)

      let capturedMsg: any = null
      ;(mockDownloadMediaMessage as any).mockImplementationOnce(async (m: any) => {
        capturedMsg = m
        return Buffer.from('e2e-png-bytes')
      })

      await startTestServer()
      const r = await rawGetV(testPort, '/media/default/E2E-IMG-1')
      expect(r.status).toBe(200)
      expect(r.headers['content-type']).toBe('image/png')
      expect(r.body.toString()).toBe('e2e-png-bytes')

      expect(capturedMsg).not.toBeNull()
      const reconstructed = capturedMsg.message.imageMessage
      expect(Buffer.isBuffer(reconstructed.mediaKey)).toBe(true)
      expect(reconstructed.mediaKey.equals(mediaKeyBytes)).toBe(true)
      expect(Buffer.isBuffer(reconstructed.fileSha256)).toBe(true)
      expect(reconstructed.fileSha256.equals(fileSha)).toBe(true)
    })

    it('round-trips an ingested image through get_message_media tool', async () => {
      const { MessageTransformer } = await import('./message-transformer')
      makeAccount(DEFAULT)
      chatOps.insert(DEFAULT, 'tool@s.whatsapp.net', 'dm', undefined, 'Tool E2E')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'tool@s.whatsapp.net') as any
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)

      const baileysMsg = {
        key: { id: 'E2E-TOOL-1', remoteJid: 'tool@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: {
          imageMessage: {
            mimetype: 'image/png', filename: 'tool.png', fileLength: 10 * 1024 * 1024,
            mediaKey: Buffer.from([1, 2, 3]),
            url: 'https://mmg.whatsapp.net/m/v/t62/tool.enc', directPath: '/v/t62/tool.enc'
          }
        }
      }
      await new (MessageTransformer as any)(DEFAULT, {} as any).processMessage(baileysMsg, chat.id)

      mockDownloadMediaMessage.mockResolvedValueOnce(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'get_message_media', { messageId: 'E2E-TOOL-1' })
      expect(result.result.isError).toBeFalsy()
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.kind).toBe('image')
      expect(sc.returnedAs).toBe('inline')
      expect(result.result.content[1].type).toBe('image')
    })
  })

  describe('resolveMedia disk-cache fallback', () => {
    const PATH = require('path')

    function seedLegacyRow(slug: string, msgId: string, contentJson: string): void {
      chatOps.insert(slug, 'legacy@s.whatsapp.net', 'dm', undefined, 'Legacy Chat')
      const chat = chatOps.getByWhatsappJid(slug, 'legacy@s.whatsapp.net') as any
      messageOps.insert(slug, chat.id, msgId, Date.now(), 'legacy@s.whatsapp.net', contentJson, true)
    }

    function dropAttachment(slug: string, msgId: string, filename: string, contents: Buffer | string): string {
      const dir = PATH.join(accountDir(slug), 'attachments', msgId)
      fs.mkdirSync(dir, { recursive: true })
      const filepath = PATH.join(dir, filename)
      fs.writeFileSync(filepath, contents)
      return filepath
    }

    beforeEach(() => {
      makeAccount(DEFAULT)
      mockDownloadMediaMessage.mockClear()
    })

    it('serves a legacy-layout disk-cached file when content_json has no *Message payload', async () => {
      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
      seedLegacyRow(DEFAULT, 'LEGACY-IMG', JSON.stringify({
        type: 'message', messageId: 'LEGACY-IMG', text: 'caption only, no rawMessage'
      }))
      const filepath = dropAttachment(DEFAULT, 'LEGACY-IMG', 'foo.jpg', bytes)

      const result = await resolveMedia(DEFAULT, 'LEGACY-IMG')
      expect('failure' in result).toBe(false)
      if ('failure' in result) return
      expect(result.media.filepath).toBe(filepath)
      expect(result.media.filename).toBe('foo.jpg')
      expect(result.media.mimeType).toBe('image/jpeg')
      expect(result.media.fileSize).toBe(bytes.length)
      expect(result.media.kind).toBe('unknown')
      expect(mockDownloadMediaMessage).not.toHaveBeenCalled()
    })

    it('returns 415 when the legacy attachment directory is missing', async () => {
      seedLegacyRow(DEFAULT, 'LEGACY-NONE', JSON.stringify({
        type: 'message', messageId: 'LEGACY-NONE', text: 'plain text'
      }))

      const result = await resolveMedia(DEFAULT, 'LEGACY-NONE')
      expect('failure' in result).toBe(true)
      if (!('failure' in result)) return
      expect(result.failure.httpStatus).toBe(415)
      expect(result.failure.errorKind).toBe('no_media')
      expect(result.failure.error).toBe('Message has no downloadable media')
    })

    it('returns 415 when the legacy attachment directory exists but is empty', async () => {
      seedLegacyRow(DEFAULT, 'LEGACY-EMPTY', JSON.stringify({
        type: 'message', messageId: 'LEGACY-EMPTY', text: 'plain text'
      }))
      fs.mkdirSync(PATH.join(accountDir(DEFAULT), 'attachments', 'LEGACY-EMPTY'), { recursive: true })

      const result = await resolveMedia(DEFAULT, 'LEGACY-EMPTY')
      expect('failure' in result).toBe(true)
      if (!('failure' in result)) return
      expect(result.failure.httpStatus).toBe(415)
      expect(result.failure.error).toBe('Message has no downloadable media')
    })

    it('returns 415 Message content is not valid JSON when content_json fails to parse', async () => {
      chatOps.insert(DEFAULT, 'badjson@s.whatsapp.net', 'dm', undefined, 'Bad JSON')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'badjson@s.whatsapp.net') as any
      messageOps.insert(DEFAULT, chat.id, 'LEGACY-BADJSON', Date.now(), 'sender@s.whatsapp.net', '{not valid json', true)
      dropAttachment(DEFAULT, 'LEGACY-BADJSON', 'should-not-be-served.jpg', Buffer.from('ignored'))

      const result = await resolveMedia(DEFAULT, 'LEGACY-BADJSON')
      expect('failure' in result).toBe(true)
      if (!('failure' in result)) return
      expect(result.failure.httpStatus).toBe(415)
      expect(result.failure.error).toBe('Message content is not valid JSON')
    })

    it('still serves the happy-path v1.6.0 cache hit when rawMessage is present', async () => {
      const bytes = Buffer.from('happy-png-bytes')
      chatOps.insert(DEFAULT, 'happy@s.whatsapp.net', 'dm', undefined, 'Happy')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'happy@s.whatsapp.net') as any
      messageOps.insert(DEFAULT, chat.id, 'HAPPY-IMG', Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: 'HAPPY-IMG',
        rawMessage: { imageMessage: { mimetype: 'image/png', fileLength: bytes.length } }
      }), true)
      dropAttachment(DEFAULT, 'HAPPY-IMG', 'image_HAPPY-IMG.png', bytes)

      const result = await resolveMedia(DEFAULT, 'HAPPY-IMG')
      expect('failure' in result).toBe(false)
      if ('failure' in result) return
      expect(result.media.kind).toBe('image')
      expect(result.media.mimeType).toBe('image/png')
      expect(result.media.filename).toBe('image_HAPPY-IMG.png')
      expect(result.media.fileSize).toBe(bytes.length)
      expect(mockDownloadMediaMessage).not.toHaveBeenCalled()
    })

    it('picks the lexicographically-first entry and logs a warning when the legacy dir has multiple files', async () => {
      seedLegacyRow(DEFAULT, 'LEGACY-MULTI', JSON.stringify({
        type: 'message', messageId: 'LEGACY-MULTI', text: 'plain text'
      }))
      dropAttachment(DEFAULT, 'LEGACY-MULTI', 'b.png', Buffer.from('second'))
      dropAttachment(DEFAULT, 'LEGACY-MULTI', 'a.jpg', Buffer.from('first-bytes'))

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const result = await resolveMedia(DEFAULT, 'LEGACY-MULTI')
        expect('failure' in result).toBe(false)
        if ('failure' in result) return
        expect(result.media.filename).toBe('a.jpg')
        expect(result.media.mimeType).toBe('image/jpeg')
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy.mock.calls[0][0]).toContain('LEGACY-MULTI')
        expect(warnSpy.mock.calls[0][0]).toContain('2 files')
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('send_message media file paths', () => {
    const PATH = require('path')

    function captureSocket() {
      const calls: Array<{ jid: string; content: any }> = []
      const socket = {
        sendMessage: vi.fn(async (jid: string, content: any) => {
          calls.push({ jid, content })
          return { key: { id: 'OUT1' } }
        })
      }
      return { socket, calls }
    }

    function writeTmp(name: string, contents: Buffer): string {
      const p = PATH.join(testDir, name)
      fs.writeFileSync(p, contents)
      return p
    }

    beforeEach(() => { makeAccount(DEFAULT) })

    it('round-trips a voice note from get_message_media cache via a file:// path with byte-identical payload and no base64', async () => {
      // Seed a voice message + its cached bytes on account A. `resolveMedia`
      // returns the same `filepath` that get_message_media output:"file" emits.
      makeAccount('acctb')
      const bytes = Buffer.from('ogg-opus-voice-note-bytes')
      const msgId = 'RT-VOICE-1'
      chatOps.insert(DEFAULT, 'rt@s.whatsapp.net', 'dm', undefined, 'RT Chat')
      const chat = chatOps.getByWhatsappJid(DEFAULT, 'rt@s.whatsapp.net') as any
      messageOps.insert(DEFAULT, chat.id, msgId, Date.now(), 'sender@s.whatsapp.net', JSON.stringify({
        type: 'message', messageId: msgId, timestamp: new Date().toISOString(),
        sender: { name: 'Sender', phone: '+123' },
        message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true, fileLength: bytes.length } }
      }), true)
      const dir = PATH.join(accountDir(DEFAULT), 'attachments', msgId)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(PATH.join(dir, `voice_${msgId}.ogg`), bytes)

      const resolved = await resolveMedia(DEFAULT, msgId)
      expect('failure' in resolved).toBe(false)
      if ('failure' in resolved) return
      const filePath = resolved.media.filepath

      const { socket, calls } = captureSocket()
      setManager('acctb', { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp/acctb', 'send_message', {
        jid: 'dest@s.whatsapp.net', text: 'forwarded', attachmentPath: pathToFileURL(filePath).href
      })

      expect(result.result.isError).toBeFalsy()
      const sc = result.result.structuredContent
      expect(sc.ok).toBe(true)
      expect(sc.attachment.kind).toBe('voice')
      expect(sc.attachment.filename).toBe(`voice_${msgId}.ogg`)

      expect(calls).toHaveLength(1)
      const content = calls[0].content
      expect(Buffer.isBuffer(content.audio)).toBe(true)
      expect(Buffer.compare(content.audio, bytes)).toBe(0)
      expect(content.ptt).toBe(true)
      expect(content.mimetype).toBe('audio/ogg; codecs=opus')
      expect(JSON.stringify(result.result.structuredContent)).not.toContain(bytes.toString('base64'))
    })

    it('regression: an absolute image path still sends as an image', async () => {
      const filePath = writeTmp('reg.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const { socket, calls } = captureSocket()
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'cap', attachmentPath: filePath
      })
      expect(result.result.structuredContent.attachment.kind).toBe('image')
      expect(calls[0].content).toEqual({ image: expect.any(Buffer), caption: 'cap' })
    })

    it('regression: an absolute document path still sends as a document', async () => {
      const filePath = writeTmp('reg.pdf', Buffer.from('%PDF-1.4'))
      const { socket, calls } = captureSocket()
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'cap', attachmentPath: filePath
      })
      expect(result.result.structuredContent.attachment.kind).toBe('document')
      expect(calls[0].content).toEqual({ document: expect.any(Buffer), fileName: 'reg.pdf', caption: 'cap' })
    })

    it('sends an .mp4 as a video and an .mp3 as audio', async () => {
      const videoPath = writeTmp('clip.mp4', Buffer.from('mp4-bytes'))
      const audioPath = writeTmp('song.mp3', Buffer.from('mp3-bytes'))
      const { socket, calls } = captureSocket()
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const v = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'v', attachmentPath: videoPath
      })
      expect(v.result.structuredContent.attachment.kind).toBe('video')
      expect(calls[0].content).toEqual({ video: expect.any(Buffer), caption: 'v' })

      const a = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'a', attachmentPath: audioPath
      })
      expect(a.result.structuredContent.attachment.kind).toBe('audio')
      expect(calls[1].content.mimetype).toBe('audio/mpeg')
      expect(Buffer.isBuffer(calls[1].content.audio)).toBe(true)
    })

    it('honors the mediaType override for an unknown extension', async () => {
      const filePath = writeTmp('note.bin', Buffer.from('opaque'))
      const { socket, calls } = captureSocket()
      setManager(DEFAULT, { socket } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'x', attachmentPath: filePath, mediaType: 'audio'
      })
      expect(result.result.structuredContent.attachment.kind).toBe('audio')
      expect(Buffer.isBuffer(calls[0].content.audio)).toBe(true)
      expect(calls[0].content.mimetype).toBeUndefined()
    })

    it('rejects a directory with errorKind=attachment_not_a_file', async () => {
      const dirPath = PATH.join(testDir, 'a-directory')
      fs.mkdirSync(dirPath, { recursive: true })
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      await startTestServer()

      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'x', attachmentPath: dirPath
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0].text).toContain('not a regular file')
      expect(result.result.structuredContent.errorKind).toBe('attachment_not_a_file')
    })

    it('rejects a missing file with errorKind=attachment_not_found', async () => {
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      await startTestServer()
      const result = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: 'd@s.whatsapp.net', text: 'x', attachmentPath: PATH.join(testDir, 'nope.jpg')
      })
      expect(result.result.isError).toBe(true)
      expect(result.result.structuredContent.errorKind).toBe('attachment_not_found')
    })

    const canTestUnreadable = process.platform !== 'win32' &&
      !(typeof process.getuid === 'function' && process.getuid() === 0)
    it.skipIf(!canTestUnreadable)('rejects an unreadable file with errorKind=attachment_unreadable', async () => {
      const filePath = writeTmp('secret.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      fs.chmodSync(filePath, 0o000)
      setManager(DEFAULT, { socket: { sendMessage: vi.fn() } } as any)
      await startTestServer()
      try {
        const result = await callMcpTool(testPort, '/mcp', 'send_message', {
          jid: 'd@s.whatsapp.net', text: 'x', attachmentPath: filePath
        })
        expect(result.result.isError).toBe(true)
        expect(result.result.structuredContent.errorKind).toBe('attachment_unreadable')
      } finally {
        fs.chmodSync(filePath, 0o644)
      }
    })
  })

  describe('send_message path helpers (unit)', () => {
    it('normalizeAttachmentPath returns plain absolute paths unchanged', () => {
      expect(normalizeAttachmentPath('/tmp/voice.ogg')).toBe('/tmp/voice.ogg')
    })

    it('normalizeAttachmentPath decodes a file:// URI to a host path', () => {
      const p = pathToFileURL('/tmp/a folder/voice note.ogg').href
      expect(normalizeAttachmentPath(p)).toBe('/tmp/a folder/voice note.ogg')
    })

    it('inferSendMediaType maps extensions to WhatsApp media kinds', () => {
      expect(inferSendMediaType('/x/a.ogg')).toEqual({ kind: 'voice', mimetype: 'audio/ogg; codecs=opus' })
      expect(inferSendMediaType('/x/a.opus')).toEqual({ kind: 'voice', mimetype: 'audio/ogg; codecs=opus' })
      expect(inferSendMediaType('/x/a.mp3')).toEqual({ kind: 'audio', mimetype: 'audio/mpeg' })
      expect(inferSendMediaType('/x/a.m4a').kind).toBe('audio')
      expect(inferSendMediaType('/x/a.wav').kind).toBe('audio')
      expect(inferSendMediaType('/x/a.aac').kind).toBe('audio')
      expect(inferSendMediaType('/x/a.JPG').kind).toBe('image')
      expect(inferSendMediaType('/x/a.png').kind).toBe('image')
      expect(inferSendMediaType('/x/a.webp').kind).toBe('image')
      expect(inferSendMediaType('/x/a.mp4')).toEqual({ kind: 'video', mimetype: 'video/mp4' })
      expect(inferSendMediaType('/x/a.mov').kind).toBe('video')
      expect(inferSendMediaType('/x/a.3gp').kind).toBe('video')
      expect(inferSendMediaType('/x/a.pdf')).toEqual({ kind: 'document' })
      expect(inferSendMediaType('/x/a.unknownext')).toEqual({ kind: 'document' })
    })

    it('inferSendMediaType honors an explicit override while keeping the ext mimetype', () => {
      expect(inferSendMediaType('/x/a.mp3', 'document')).toEqual({ kind: 'document', mimetype: 'audio/mpeg' })
      expect(inferSendMediaType('/x/a.bin', 'audio')).toEqual({ kind: 'audio', mimetype: undefined })
    })
  })

  describe('MCP tool schema generation and validation (Zod v4)', () => {
    beforeEach(() => {
      makeAccount(DEFAULT)
    })

    it('emits valid JSON Schemas with defaults, enums, descriptions, and systemDetails record for all tools', async () => {
      await startTestServer()
      const response = await makeRequest({
        hostname: '127.0.0.1', port: testPort, path: '/mcp', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }
      }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
      expect(response.status).toBe(200)
      const dataMatch = response.body.match(/data: (.+)\n/)
      const tools = (dataMatch ? JSON.parse(dataMatch[1]) : JSON.parse(response.body)).result.tools as any[]

      const expectedTools = [
        'search_chats',
        'get_chat_history',
        'get_recent_messages',
        'get_unread_messages',
        'send_message',
        'react_to_message',
        'get_message_media'
      ]
      expect(tools.map((t) => t.name).sort()).toEqual([...expectedTools].sort())

      for (const tool of tools) {
        expect(tool.inputSchema?.type).toBe('object')
        expect(tool.outputSchema?.type).toBe('object')
      }

      const searchChats = tools.find((t) => t.name === 'search_chats')
      expect(searchChats.inputSchema.required).toEqual(['query'])
      expect(searchChats.inputSchema.properties.limit.default).toBe(20)
      expect(searchChats.inputSchema.properties.query.description).toContain('Search query')

      const history = tools.find((t) => t.name === 'get_chat_history')
      expect(history.inputSchema.required).toEqual(['jid'])
      expect(history.inputSchema.properties.limit.default).toBe(100)
      expect(history.inputSchema.properties.includeMessageIds.default).toBe(false)
      const systemDetailsSchema = history.outputSchema.properties.messages.items.properties.systemDetails
      expect(systemDetailsSchema?.type).toBe('object')

      const sendMsg = tools.find((t) => t.name === 'send_message')
      expect(sendMsg.inputSchema.required).toEqual(['jid', 'text'])
      expect(sendMsg.inputSchema.properties.mediaType.enum).toEqual(['image', 'voice', 'audio', 'video', 'document'])

      const getMedia = tools.find((t) => t.name === 'get_message_media')
      expect(getMedia.inputSchema.required).toEqual(['messageId'])
      expect(getMedia.inputSchema.properties.output.enum).toEqual(['auto', 'inline', 'file'])
    })

    it('validates tool inputs and systemDetails structured output end-to-end under Zod v4', async () => {
      const chatJid = 'zod4-sys@g.us'
      chatOps.insert(DEFAULT, chatJid, 'group', undefined, 'Zod4 Group', 1)
      const chat = chatOps.getByWhatsappJid(DEFAULT, chatJid) as any
      const ts = Date.now() - 1000
      messageOps.insert(DEFAULT, chat.id, 'sys-zod4-1', ts, 'system', JSON.stringify({
        type: 'system',
        messageId: 'sys-zod4-1',
        timestamp: new Date(ts).toISOString(),
        systemType: 'group_subject_change',
        details: { actor: 'Alice', count: 2, nested: { old: 'A', next: 'B' } }
      }), false)

      await startTestServer()

      const badType = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'hello', limit: 'not-a-number' })
      expect(badType.result?.isError).toBe(true)
      expect(badType.result?.content?.[0]?.text).toContain('Input validation error')

      const badEnum = await callMcpTool(testPort, '/mcp', 'send_message', {
        jid: '12345@s.whatsapp.net', text: 'hi', mediaType: 'invalid_kind'
      })
      expect(badEnum.result?.isError).toBe(true)
      expect(badEnum.result?.content?.[0]?.text).toContain('Input validation error')

      const validDefaulted = await callMcpTool(testPort, '/mcp', 'search_chats', { query: 'no-such-chat-xyz' })
      expect(validDefaulted.error).toBeUndefined()
      expect(validDefaulted.result?.isError).toBeFalsy()
      expect(validDefaulted.result?.structuredContent).toEqual({ query: 'no-such-chat-xyz', results: [] })

      const history = await callMcpTool(testPort, '/mcp', 'get_chat_history', { jid: chatJid })
      expect(history.error).toBeUndefined()
      expect(history.result?.isError).toBeFalsy()
      expect(history.result?.structuredContent?.messages).toHaveLength(1)
      expect(history.result?.structuredContent?.messages[0].systemDetails).toEqual({
        actor: 'Alice',
        count: 2,
        nested: { old: 'A', next: 'B' }
      })
    })
  })
})

