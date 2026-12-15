import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import OracleProvider from '../backend/providers/compute/OracleProvider.mjs'
import AzureProvider from '../backend/providers/compute/AzureProvider.mjs'
import AwsProvider from '../backend/providers/compute/AwsProvider.mjs'

const account = { id: 'azure-account', name: 'Azure', computeProvider: 'azure', credentials: { password: 'cloud-secret-123', subscriptionId: 'sub' } }
const settingsDb = { data: { auth: { username: 'admin', passwordHash: 'test-hash', passwordSalt: 'test-salt', sessions: [{ token: 'browser-session' }] } }, write: mock.fn(async () => {}) }
const tasksDb = { data: { tasks: [] }, write: async () => {} }
const logs = []
const listInstances = mock.fn(async () => [{ id: 'vm', displayName: 'VM', raw: { password: 'raw-secret' }, adminPassword: 'password-value' }])
const instanceAction = mock.fn(async () => ({ success: true }))
const prepareFreeCreate = mock.fn(async params => ({ ...params, location: 'westus', vmSize: 'Standard_B2pts_v2' }))
const subscriptions = []
const accounts = [account, { id: 'disabled', enabled: false }]
const providers = new Map()
const trafficUsageDb = { data: { records: [] }, write: async () => {} }
mock.module(new URL('../backend/db.mjs', import.meta.url).href, { namedExports: {
  settingsDb, tasksDb, trafficUsageDb, accountsDb: { data: { accounts } },
  dnsAccountsDb: { data: { dnsAccounts: [{ id: 'dns', name: 'DNS', dnsProvider: 'cloudflare', credentials: { apiToken: 'dns-secret-123' } }] } }
} })
mock.module(new URL('../backend/providers/registry.mjs', import.meta.url).href, { namedExports: {
  getComputeProvider: a => providers.get(a.id) || ({ useSubscription: id => subscriptions.push(id), listInstances, instanceAction, prepareFreeCreate,
    listEligibleSubscriptions: async () => [{ subscriptionId: 'sub' }], listCreateOptions: async () => ({ options: [] }),
    getBilling: async () => ({ total: 1, services: [], status: 'ok' }) }),
  getDnsProvider: () => ({ listRecords: async () => [{ name: 'example.test', type: 'A', content: '192.0.2.1' }] })
} })
mock.module(new URL('../backend/utils/operationLog.mjs', import.meta.url).href, { namedExports: { appendOperationLog: async entry => logs.push(entry) } })
const auth = await import('../backend/utils/mcpAuth.mjs')
const { getCurrentMonthPeriod } = await import('../backend/services/trafficUsage.mjs')
const { default: mcpRouter } = await import('../backend/routes/mcp.mjs')
const { default: settingsRouter } = await import('../backend/routes/mcpSettings.mjs')
const { authRequired } = await import('../backend/routes/auth.mjs')
const app = express()
app.use('/mcp', mcpRouter)
app.use('/api/settings/mcp', express.json(), authRequired, settingsRouter)
const httpServer = app.listen(0, '127.0.0.1')
await once(httpServer, 'listening')
const base = `http://127.0.0.1:${httpServer.address().port}`
const clients = []
after(async () => {
  await Promise.all(clients.map(client => client.close().catch(() => {})))
  await new Promise(resolve => httpServer.close(resolve))
})
async function connect(token) {
  const client = new Client({ name: 'test', version: '1.0.0' })
  clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return client
}
const tokenInput = { name: 'test-client', mode: 'read', expiresInDays: 90 }
const parse = result => JSON.parse(result.content[0].text)

test('settings validate input, default to read-only, and expose the token only once', async () => {
  assert.equal(auth.getMcpSettings().enabled, false)
  const post = body => fetch(base + '/api/settings/mcp/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer browser-session' }, body: JSON.stringify(body) })
  assert.equal((await post({ name: 'bad', mode: 'admin' })).status, 400)
  assert.equal((await post({ name: 'bad', expiresInDays: 0 })).status, 400)
  const response = await post({ name: 'default' })
  assert.equal(response.status, 201)
  const created = await response.json()
  assert.equal(created.mode, 'read')
  assert.match(created.token, /^cm_mcp_[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(settingsDb.data).includes(created.token))
  assert.equal((await fetch(base + '/api/settings/mcp')).status, 401)
  assert.equal((await fetch(base + '/api/settings/mcp', { headers: { Authorization: `Bearer ${created.token}` } })).status, 401)
  const safe = await (await fetch(base + '/api/settings/mcp', { headers: { Authorization: 'Bearer browser-session' } })).text()
  assert.ok(!safe.includes(created.token))
  assert.ok(!safe.includes('tokenHash'))
  await assert.rejects(auth.saveMcpSettings({ enabled: true, allowedOrigins: ['https://client.test/path'] }))
  await assert.rejects(auth.saveMcpSettings({ enabled: true, allowedOrigins: ['https://*.client.test'] }))
  assert.equal(auth.getMcpSettings().enabled, false)
  await auth.saveMcpSettings({ enabled: true, allowedOrigins: ['https://client.test'] })
})

test('official MCP client initializes, discovers read tools, and cannot invoke writes', async () => {
  const token = await auth.createMcpToken(tokenInput)
  const client = await connect(token.token)
  const { tools } = await client.listTools()
  assert.ok(tools.some(t => t.name === 'list_accounts'))
  assert.ok(tools.every(t => t.annotations.readOnlyHint))
  assert.ok(!tools.some(t => t.name === 'create_instance'))
  const accounts = parse(await client.callTool({ name: 'list_accounts', arguments: {} }))
  assert.deepEqual(accounts.compute, [{ id: account.id, name: account.name, provider: 'azure' }])
  assert.ok(!JSON.stringify(accounts).includes('secret'))
  const denied = await client.callTool({ name: 'instance_action', arguments: { accountId: account.id, subscriptionId: 'sub', instanceId: 'vm', action: 'START' } })
  assert.equal(denied.isError, true)
  assert.equal(instanceAction.mock.callCount(), 0)
  const missingScope = await client.callTool({ name: 'list_instances', arguments: { accountId: account.id } })
  assert.equal(missingScope.isError, true)
  assert.equal(listInstances.mock.callCount(), 0)
  const result = await client.callTool({ name: 'list_instances', arguments: { accountId: account.id, subscriptionId: 'sub' } })
  assert.deepEqual(parse(result), [{ id: 'vm', displayName: 'VM' }])
  assert.equal(subscriptions.at(-1), 'sub')
  const invalid = await client.callTool({ name: 'list_instances', arguments: { accountId: account.id, subscriptionId: 'sub', unexpected: 'field' } })
  assert.equal(invalid.isError, true)
  assert.equal(listInstances.mock.callCount(), 1)
  await auth.revokeMcpToken(token.id)
  await assert.rejects(client.listTools(), /invalid\/expired/)
})

test('HTTP boundary rejects missing/query/session/expired tokens, disabled service and unapproved origins', async () => {
  const token = await auth.createMcpToken(tokenInput)
  const headers = { Authorization: `Bearer ${token.token}` }
  for (const suffix of ['', '?token=' + token.token]) assert.equal((await fetch(base + '/mcp' + suffix)).status, 401)
  assert.equal((await fetch(base + '/mcp', { headers: { Authorization: 'Bearer browser-session' } })).status, 401)
  assert.equal((await fetch(base + '/mcp', { headers })).status, 405)
  assert.equal((await fetch(base + '/mcp', { method: 'DELETE', headers })).status, 405)
  assert.equal((await fetch(base + '/mcp/unknown', { headers })).status, 404)
  assert.equal((await fetch(base + '/mcp', { headers: { ...headers, Origin: 'https://evil.test' } })).status, 403)
  const preflight = await fetch(base + '/mcp', { method: 'OPTIONS', headers: { Origin: 'https://client.test', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://client.test')
  const stored = settingsDb.data.mcp.tokens.find(t => t.id === token.id)
  stored.expiresAt = '2000-01-01T00:00:00.000Z'
  assert.equal((await fetch(base + '/mcp', { headers })).status, 401)
  stored.expiresAt = '2099-01-01T00:00:00.000Z'
  await auth.saveMcpSettings({ enabled: false, allowedOrigins: [] })
  assert.equal((await fetch(base + '/mcp', { headers })).status, 401)
  await auth.saveMcpSettings({ enabled: true, allowedOrigins: [] })
})

test('write tokens use the shared Azure preflight/queue, preserve secrets internally, and redact tasks/errors/audit', async () => {
  const token = await auth.createMcpToken({ ...tokenInput, mode: 'write' })
  const client = await connect(token.token)
  assert.ok((await client.listTools()).tools.some(t => t.name === 'create_instance'))
  const password = 'Create-password-123!'
  const create = params => client.callTool({ name: 'create_instance', arguments: { accountId: account.id, subscriptionId: 'sub', adminPassword: password, ...params } })
  assert.equal((await create({ vmSize: 'Standard_D4s_v3' })).isError, true)
  assert.equal(tasksDb.data.tasks.length, 0)
  prepareFreeCreate.mock.mockImplementationOnce(async () => { throw new Error('benefit expired cloud-secret-123 Create-password-123!') })
  const failed = await create({})
  assert.equal(failed.isError, true)
  assert.ok(!JSON.stringify(failed).includes(password))
  assert.ok(!JSON.stringify(failed).includes('cloud-secret-123'))
  assert.equal(tasksDb.data.tasks.length, 0)
  const result = await create({})
  assert.ok(!result.isError)
  const task = tasksDb.data.tasks.at(-1)
  assert.equal(task.params.adminPassword, password)
  assert.equal(task.params.vmSize, 'Standard_B2pts_v2')
  assert.equal(task.params.createPublicIp, false)
  task.error = 'provider echoed ' + password
  const response = await client.callTool({ name: 'get_task', arguments: { taskId: task.id } })
  assert.ok(!JSON.stringify(response).includes(password))
  assert.ok(!('params' in parse(response)))
  const actionArgs = { accountId: account.id, subscriptionId: 'sub', instanceId: '/subscriptions/other/resourceGroups/group/providers/Microsoft.Compute/virtualMachines/vm', action: 'STOP' }
  assert.equal((await client.callTool({ name: 'instance_action', arguments: actionArgs })).isError, true)
  assert.equal(instanceAction.mock.callCount(), 0)
  actionArgs.instanceId = actionArgs.instanceId.replace('/other/', '/sub/')
  assert.ok(!(await client.callTool({ name: 'instance_action', arguments: actionArgs })).isError)
  assert.equal(instanceAction.mock.callCount(), 1)
  assert.ok(logs.some(entry => entry.action === 'create_instance' && entry.metadata.mcpTokenId === token.id))
  const audit = JSON.stringify(logs)
  for (const secret of [password, token.token, 'cloud-secret-123']) assert.ok(!audit.includes(secret))
})

test('malformed and oversized bodies do not leak execution slots', async () => {
  const token = await auth.createMcpToken(tokenInput)
  const headers = { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' }
  for (let i = 0; i < 10; i++) assert.equal((await fetch(base + '/mcp', { method: 'POST', headers, body: '{bad' })).status, 400)
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ data: 'x'.repeat(140000) }) })).status, 413)
  const client = await connect(token.token)
  assert.ok((await client.listTools()).tools.length > 0)
})

test('concurrent requests are bounded and slots are released after slow calls finish', async () => {
  const token = await auth.createMcpToken(tokenInput)
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let allStarted
  const started = new Promise(resolve => { allStarted = resolve })
  let count = 0
  listInstances.mock.mockImplementation(async () => {
    if (++count === 8) allStarted()
    await blocked
    return []
  })
  const headers = { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_instances', arguments: { accountId: account.id, subscriptionId: 'sub' } } })
  const pending = Array.from({ length: 8 }, () => fetch(base + '/mcp', { method: 'POST', headers, body }))
  try {
    await started
    const limited = await fetch(base + '/mcp', { method: 'POST', headers, body })
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '60')
    assert.equal(count, 8)
  } finally { release() }
  for (const response of await Promise.all(pending)) { assert.equal(response.status, 200); await response.json() }
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers, body })).status, 200)
})

test('rate limiting applies per token and failed persistence rolls back token creation', async () => {
  const token = await auth.createMcpToken(tokenInput)
  const headers = { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  for (let i = 0; i < 120; i++) {
    const response = await fetch(base + '/mcp', { method: 'POST', headers, body })
    assert.equal(response.status, 200)
    await response.json()
  }
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers, body })).status, 429)
  const before = structuredClone(settingsDb.data.mcp)
  settingsDb.write.mock.mockImplementationOnce(async () => { throw new Error('disk unavailable') })
  await assert.rejects(auth.createMcpToken(tokenInput), /disk unavailable/)
  assert.deepEqual(settingsDb.data.mcp, before)
  const another = await auth.createMcpToken(tokenInput)
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { ...headers, Authorization: `Bearer ${another.token}` }, body })).status, 200)
})

async function cloudClient(t, provider, mode = 'write') {
  await auth.saveMcpSettings({ enabled: true, allowedOrigins: [] })
  const computeProvider = provider.constructor.providerName
  const id = 'cloud-' + computeProvider
  const entry = { id, computeProvider, name: id }
  accounts.push(entry)
  providers.set(id, provider)
  const token = await auth.createMcpToken({ ...tokenInput, mode })
  t.after(async () => {
    providers.delete(id)
    accounts.splice(accounts.indexOf(entry), 1)
    await auth.revokeMcpToken(token.id)
  })
  const client = await connect(token.token)
  const call = (name, args = {}) => client.callTool({ name, arguments: { accountId: id, ...args } })
  const ok = async (name, args) => {
    const response = await call(name, args)
    assert.ok(!response.isError, response.content[0].text)
    return parse(response)
  }
  const denied = async (name, args) => assert.equal((await call(name, args)).isError, true, name)
  return { client, id, ok, denied }
}

test('cloud tools have separate read/write discovery and strict resource schemas', async t => {
  const p = new OracleProvider({})
  const reader = await cloudClient(t, p, 'read')
  const writeToken = await auth.createMcpToken({ ...tokenInput, mode: 'write' })
  const writer = await connect(writeToken.token)
  const read = (await reader.client.listTools()).tools
  const all = (await writer.listTools()).tools
  assert.equal(read.length, 18)
  assert.equal(all.length, 36)
  assert.deepEqual(read.map(t => t.name), all.filter(t => t.annotations.readOnlyHint).map(t => t.name))
  assert.ok(all.every(t => t.inputSchema.additionalProperties === false))
  assert.ok(all.find(t => t.name === 'delete_volume').annotations.destructiveHint)
  assert.ok((await reader.ok('get_capabilities')).capabilities.includes('ipv6'))
  await reader.denied('add_ipv6', { instanceId: 'i' })
  await reader.denied('list_instance_vnics', { accountId: 'disabled', instanceId: 'i' })
  await reader.denied('azure_locations', { subscriptionId: 'sub' })
  await reader.denied('list_elastic_ips')
})

function oracleNetwork() {
  const p = new OracleProvider({})
  p._ensureInitialized = async () => {}
  p.compartmentId = 'compartment'
  const attachment = vnicId => ({ instanceId: 'vm', vnicId, subnetId: 'sub-' + vnicId, lifecycleState: 'ATTACHED' })
  const vnics = {
    first: { id: 'first', isPrimary: true, publicIp: '192.0.2.1', ipv6Addresses: ['2001:db8::1'] },
    second: { id: 'second', publicIp: '192.0.2.2', privateIp: '10.0.0.2' }
  }
  p.computeClient = {
    listVnicAttachments: async ({ page, instanceId, compartmentId }) => {
      assert.equal(compartmentId, 'compartment')
      if (instanceId !== 'vm') return { items: [] }
      if (page) return { items: [attachment('second')] }
      return { items: [attachment('first'), { ...attachment('foreign'), instanceId: 'other' },
        { ...attachment('old'), lifecycleState: 'DETACHED' }], opcNextPage: 'next' }
    }
  }
  p.networkClient = {
    getVnic: async ({ vnicId }) => ({ vnic: vnics[vnicId] }),
    getSubnet: mock.fn(async () => ({ subnet: { ipv6CidrBlocks: ['2001:db8::/64'] } })),
    createIpv6: mock.fn(async () => ({ ipv6: { id: 'new', ipAddress: '2001:db8::2' } })),
    listIpv6s: async () => ({ items: [{ id: 'old', ipAddress: '2001:db8::1' }] }),
    deleteIpv6: mock.fn(async () => {})
  }
  return p
}

test('Oracle checks paged VNIC attachments, selectors, existing addresses and replacement failures', async t => {
  const provider = oracleNetwork()
  const net = provider.networkClient
  const { ok, denied } = await cloudClient(t, provider)
  const vm = { instanceId: 'vm' }
  const target = { ...vm, vnicId: 'second', expectedPublicIpv4: '192.0.2.2' }
  const vnics = await ok('list_instance_vnics', vm)
  assert.deepEqual(vnics.map(v => v.vnicId), ['first', 'second'])
  assert.deepEqual(vnics[1].publicIps, ['192.0.2.2'])
  for (const args of [vm, { ...target, instanceId: 'other' }, { ...target, expectedPublicIpv4: '192.0.2.1' },
    { ...target, vnicId: 'foreign' }, { ...target, vnicId: 'old' }, { ...target, expectedPublicIpv4: '::1' },
    { ...target, requireUnique: false }]) await denied('add_ipv6', args)
  await denied('switch_public_ip', { ...vm, ipTypes: ['ipv6'] })
  await denied('switch_public_ip', { ...target, ipTypes: [] })
  assert.equal((await ok('add_ipv6', { ...vm, vnicId: 'first' })).created, false)
  assert.equal(net.getSubnet.mock.callCount(), 0)
  assert.equal(net.createIpv6.mock.callCount(), 0)
  const added = await ok('add_ipv6', { ...vm, expectedPublicIpv4: '192.0.2.2' })
  assert.deepEqual(added, { vnicId: 'second', ipAddress: '2001:db8::2', created: true })
  assert.deepEqual(net.getSubnet.mock.calls[0].arguments, [{ subnetId: 'sub-second' }])
  assert.deepEqual(net.createIpv6.mock.calls[0].arguments, [{ createIpv6Details: { vnicId: 'second' } }])
  assert.equal(logs.at(-1).metadata.vnicId, 'second')
  await ok('add_ipv6', { ...vm, vnicId: 'first', allowAdditional: true })
  assert.equal(net.createIpv6.mock.callCount(), 2)
  net.createIpv6.mock.mockImplementationOnce(async () => { throw new Error('no quota') })
  const change = { ...vm, vnicId: 'first', ipTypes: ['ipv6'] }
  await denied('switch_public_ip', change)
  assert.equal(net.deleteIpv6.mock.callCount(), 0)
  assert.equal((await ok('switch_public_ip', change)).newIpv6, '2001:db8::2')
  assert.deepEqual(net.deleteIpv6.mock.calls[0].arguments, [{ ipv6Id: 'old' }])
})

test('Oracle only enables shared IPv6 with opt-in and reuses the existing VCN prefix', async t => {
  const p = oracleNetwork()
  const { ok, denied } = await cloudClient(t, p)
  const target = { instanceId: 'vm', vnicId: 'second' }
  const subnet = { vcnId: 'vcn' }
  const net = p.networkClient
  net.getSubnet = async () => ({ subnet, etag: 's1' })
  net.getVcn = mock.fn(async () => ({ vcn: { ipv6CidrBlocks: ['2001:db8:1::/56'] } }))
  net.listSubnets = async () => ({ items: [{ ipv6CidrBlocks: ['2001:0db8:1:0::/64'] }] })
  net.updateSubnet = mock.fn(async ({ updateSubnetDetails }) => Object.assign(subnet, updateSubnetDetails))
  await denied('add_ipv6', target)
  assert.equal(net.getVcn.mock.callCount(), 0)
  assert.equal(net.createIpv6.mock.callCount(), 0)
  await ok('add_ipv6', { ...target, allowNetworkSetup: true })
  assert.deepEqual(net.updateSubnet.mock.calls[0].arguments, [{
    subnetId: 'sub-second', ifMatch: 's1', updateSubnetDetails: { ipv6CidrBlock: '2001:db8:1:1::/64' }
  }])
  assert.equal(net.createIpv6.mock.callCount(), 1)
})

test('Oracle rechecks IPv4 after enabling a VCN and stops if the matching address moved', async t => {
  const p = oracleNetwork()
  const { denied } = await cloudClient(t, p)
  const net = p.networkClient
  const vcn = {}
  const subnet = { vcnId: 'vcn' }
  net.getSubnet = async () => ({ subnet })
  net.getVcn = async () => ({ vcn, etag: 'v1' })
  net.addIpv6VcnCidr = mock.fn(async () => { vcn.ipv6CidrBlocks = ['2001:db8:2::/56'] })
  net.listSubnets = async () => ({ items: [] })
  const getVnic = net.getVnic
  net.updateSubnet = async ({ updateSubnetDetails }) => {
    Object.assign(subnet, updateSubnetDetails)
    const { vnic } = await getVnic({ vnicId: 'second' })
    vnic.publicIp = '192.0.2.99'
  }
  await denied('add_ipv6', { instanceId: 'vm', expectedPublicIpv4: '192.0.2.2', allowNetworkSetup: true })
  assert.deepEqual(net.addIpv6VcnCidr.mock.calls[0].arguments, [{
    vcnId: 'vcn', ifMatch: 'v1', addVcnIpv6CidrDetails: { isOracleGuaAllocationEnabled: true }
  }])
  assert.match(logs.at(-1).error, /IPv4 已变化/)
  assert.equal(net.createIpv6.mock.callCount(), 0)
})

test('Oracle IPv4 switch verifies ownership before removing the old address', async t => {
  const p = oracleNetwork()
  const { ok, denied } = await cloudClient(t, p)
  const net = p.networkClient
  net.listPrivateIps = async () => ({ items: [
    { vnicId: 'second', id: 'secondary' }, { vnicId: 'second', id: 'primary', isPrimary: true }
  ] })
  const publicIp = { id: 'old', assignedEntityId: 'different' }
  net.getPublicIpByIpAddress = async () => ({ publicIp, etag: 'ip1' })
  net.deletePublicIp = mock.fn(async () => {})
  net.createPublicIp = mock.fn(async () => ({ publicIp: { ipAddress: '192.0.2.42' } }))
  const args = { instanceId: 'vm', ipTypes: ['ipv4'], expectedPublicIpv4: '192.0.2.2' }
  await denied('switch_public_ip', args)
  assert.equal(net.deletePublicIp.mock.callCount(), 0)
  publicIp.assignedEntityId = 'primary'
  assert.equal((await ok('switch_public_ip', args)).newIpv4, '192.0.2.42')
  assert.deepEqual(net.deletePublicIp.mock.calls[0].arguments, [{ publicIpId: 'old', ifMatch: 'ip1' }])
  assert.equal(net.createPublicIp.mock.calls[0].arguments[0].createPublicIpDetails.privateIpId, 'primary')
})

test('Oracle validates resource edits and requires explicit confirmation for destructive shared operations', async t => {
  const p = new OracleProvider({})
  for (const method of ['listBootVolumes', 'resizeBootVolume', 'deleteBootVolume', 'renameInstance', 'modifyInstanceConfig',
    'allowAllInboundTraffic', 'createNetwork']) {
    p[method] = mock.fn(async () => ({ ok: true, raw: { password: 'secret' } }))
  }
  const { ok, denied } = await cloudClient(t, p)
  const instance = { instanceId: 'vm' }
  const volume = { volumeId: 'vol' }
  assert.deepEqual(await ok('list_volumes'), { ok: true })
  await denied('resize_volume', { ...volume, sizeInGBs: 10.2 })
  await ok('resize_volume', { ...volume, sizeInGBs: 60 })
  assert.deepEqual(p.resizeBootVolume.mock.calls[0].arguments, ['vol', 60])
  await denied('rename_instance', { ...instance, displayName: 'bad\nname' })
  await ok('rename_instance', { ...instance, displayName: ' VM ' })
  assert.deepEqual(p.renameInstance.mock.calls[0].arguments, ['vm', 'VM'])
  await denied('modify_instance_config', { ...instance, ocpus: 0, memoryGb: 4 })
  await ok('modify_instance_config', { ...instance, ocpus: 1, memoryGb: 4 })
  assert.deepEqual(p.modifyInstanceConfig.mock.calls[0].arguments, ['vm', { ocpus: 1, memoryGb: 4 }])
  for (const [tool, method, args] of [['delete_volume', 'deleteBootVolume', volume],
    ['allow_all_inbound_traffic', 'allowAllInboundTraffic', instance], ['setup_network', 'createNetwork', {}]]) {
    await denied(tool, args)
    assert.equal(p[method].mock.callCount(), 0)
    await ok(tool, { ...args, confirm: true })
    assert.equal(p[method].mock.callCount(), 1)
  }
})

test('AWS checks the primary interface and preserves Elastic IPs associated without an instance ID', async t => {
  const p = new AwsProvider({ credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
  const { ok, denied } = await cloudClient(t, p)
  const released = []
  const main = { NetworkInterfaceId: 'eni-main', Attachment: { DeviceIndex: 0 }, Association: { PublicIp: '192.0.2.1' } }
  p.client.send = async command => {
    switch (command.constructor.name) {
      case 'DescribeInstancesCommand':
        return { Reservations: [{ Instances: [{ InstanceId: 'vm', PublicIpAddress: '192.0.2.1',
          NetworkInterfaces: [{ NetworkInterfaceId: 'eni-other', Attachment: { DeviceIndex: 1 } }, main] }] }] }
      case 'DescribeAddressesCommand':
        return { Addresses: [
          { AllocationId: 'busy', NetworkInterfaceId: 'eni-other' }, { AllocationId: 'assoc', AssociationId: 'a' },
          { AllocationId: 'unused', PublicIp: '192.0.2.8' }
        ] }
      case 'ReleaseAddressCommand':
        released.push(command.input.AllocationId)
        return {}
      case 'AssignIpv6AddressesCommand':
        assert.equal(command.input.NetworkInterfaceId, main.NetworkInterfaceId)
        return { AssignedIpv6Addresses: ['2001:db8::1'] }
      default: throw new Error('unexpected request')
    }
  }
  const vm = { instanceId: 'vm' }
  assert.deepEqual((await ok('list_instance_vnics', vm))[1].publicIps, ['192.0.2.1'])
  await denied('add_ipv6', vm)
  await denied('switch_public_ip', { ...vm, ipTypes: ['ipv6'], vnicId: 'eni-other' })
  await denied('switch_public_ip', { ...vm, ipTypes: ['ipv6'], expectedPublicIpv4: '192.0.2.3' })
  assert.equal((await ok('switch_public_ip', { ...vm, ipTypes: ['ipv6'], vnicId: 'eni-main' })).newIpv6, '2001:db8::1')
  assert.deepEqual((await ok('list_elastic_ips')).map(ip => ip.associated), [true, true, false])
  await denied('release_unused_elastic_ips')
  assert.deepEqual(released, [])
  assert.equal((await ok('release_unused_elastic_ips', { confirm: true })).released, 1)
  assert.deepEqual(released, ['unused'])
})

test('Azure scopes IPs, interface reads, locations, billing and traffic to the selected subscription', async t => {
  const p = new AzureProvider({ name: 'test', credentials: { tenant: 'test', appId: 'test', password: 'test' } })
  const { ok, denied, id } = await cloudClient(t, p)
  const scope = { subscriptionId: 'sub' }
  const baseId = '/subscriptions/sub/resourceGroups/rg/providers/'
  const instanceId = baseId + 'Microsoft.Compute/virtualMachines/test'
  const publicIpId = baseId + 'Microsoft.Network/publicIPAddresses/test'
  const nicId = baseId + 'Microsoft.Network/networkInterfaces/test'
  const vm = { ...scope, instanceId }
  const ip = { ...scope, publicIpId }
  const otherIp = publicIpId.replace('/sub/', '/other/')
  p._ensureInitialized = async () => {
    p.subscriptionId = p.selectedSubscriptionId
    p.computeClient = { virtualMachines: { get: async () => ({ id: instanceId, networkProfile: { networkInterfaces: [{ id: nicId }] } }) } }
  }
  p._getNicById = async () => ({ ipConfigurations: [{ publicIPAddress: { id: publicIpId } }] })
  p._getPublicIpById = async () => ({ ipAddress: '192.0.2.3' })
  for (const name of ['listPublicIps', 'createPublicIp', 'bindPublicIp', 'deletePublicIp', 'listLocations', 'listVmSizes', 'getSubscriptionBilling']) {
    p[name] = mock.fn(async (...args) => ({ args, selected: p.selectedSubscriptionId }))
  }
  assert.equal((await ok('get_capabilities')).costPolicy.publicIp.chargeable, true)
  await denied('list_instance_vnics', { instanceId })
  assert.deepEqual((await ok('list_instance_vnics', vm))[0].publicIps, ['192.0.2.3'])
  await denied('delete_public_ip', { ...scope, publicIpId: otherIp })
  await denied('bind_public_ip', { ...vm, mode: 'existing', publicIpId: otherIp })
  await denied('bind_public_ip', { ...vm, mode: 'existing' })
  await denied('bind_public_ip', { ...vm, mode: 'new', publicIpId })
  await denied('create_public_ip', { ...scope, location: 'eastus', requestId: 'short' })
  for (const method of ['bindPublicIp', 'deletePublicIp', 'createPublicIp']) assert.equal(p[method].mock.callCount(), 0)
  assert.equal((await ok('list_public_ips', scope)).selected, 'sub')
  const create = { location: 'eastus', requestId: 'request-id-0001234' }
  assert.deepEqual((await ok('create_public_ip', { ...scope, ...create })).args, [create])
  assert.deepEqual((await ok('bind_public_ip', { ...vm, mode: 'existing', publicIpId })).args, [instanceId, { mode: 'existing', publicIpId }])
  assert.deepEqual((await ok('delete_public_ip', ip)).args, [publicIpId, { detachUnusedNic: false }])
  assert.deepEqual((await ok('azure_locations', scope)).args, ['sub'])
  assert.deepEqual((await ok('azure_vm_sizes', { ...scope, location: 'eastus' })).args, ['eastus', 'sub'])
  assert.deepEqual((await ok('azure_subscription_billing', scope)).args, ['sub'])
  const other = { accountId: id, instanceId: instanceId.replace('/sub/', '/other/'), monthKey: getCurrentMonthPeriod().monthKey }
  trafficUsageDb.data.records = [other]
  p.listInstances = async () => [{ id: instanceId }]
  p.getNetworkUsage = async () => new Map([[instanceId, { inBytes: 10, outBytes: 20 }]])
  const traffic = await ok('get_traffic_usage', scope)
  assert.equal(traffic.totalOutBytes, 20)
  assert.deepEqual(traffic.items.map(row => row.instanceId), [instanceId])
  assert.ok(trafficUsageDb.data.records.includes(other))
})
