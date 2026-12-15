import { createHash, createPublicKey } from 'crypto'
import ipaddr from 'ipaddr.js'
import { validateOracleInstancePassword } from '../../utils/oraclePassword.mjs'
import BaseComputeProvider from './BaseComputeProvider.mjs'
import { billingNumber, billingTotals, groupBillingRows, withBillingNetworkRetry } from '../../utils/billing.mjs'

let ociSdkPromise = null
const PAID_COMPUTE_CORE_LIMIT_NAMES = [
  'standard-e4-core-count',
  'standard-e5-core-count',
  'standard3-core-count',
  'standard2-core-count'
]

async function loadOciSdk() {
  if (!ociSdkPromise) {
    ociSdkPromise = import('oci-sdk').then((mod) => mod.default || mod)
  }
  return ociSdkPromise
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const normalized = String(value).replace(/,/g, '').trim()
  const number = Number(normalized)
  return Number.isFinite(number) ? number : null
}

function hasPositiveValue(item, fields) {
  return fields.some((field) => {
    const number = toNumber(item?.[field])
    return number !== null && number > 0
  })
}

function includesAny(text, needles) {
  const normalized = String(text || '').toLowerCase()
  return needles.some((needle) => normalized.includes(needle))
}

function meaningfulPaymentValue(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized || ['0', 'none', 'no', 'n/a', 'na', 'null', 'undefined'].includes(normalized)) return false
  if (includesAny(normalized, ['no payg', 'no_payg', 'not applicable'])) return false
  return true
}

function subscriptionTextParts(item) {
  return [
    item?.serviceName,
    item?.type,
    item?.product?.name,
    item?.product?.partNumber,
    item?.pricingModel,
    item?.programType,
    item?.promoType,
    item?.promotionPricingType,
    item?.ratecardType
  ]
}

function hasFreeTierSignal(item) {
  return subscriptionTextParts(item).some((part) => includesAny(part, ['free tier', 'always free', 'free trial', 'trial']))
}

function hasUniversalCreditsSignal(item) {
  return subscriptionTextParts(item).some((part) => includesAny(part, ['universal credits']))
}

function hasFreeAccountSignal(item) {
  return hasFreeTierSignal(item) || hasUniversalCreditsSignal(item)
}

function paidEvidence(item, options = {}) {
  const hasFreeSignal = options.freeContext || hasFreeAccountSignal(item)

  const paidText = [
    item?.pricingModel,
    item?.programType,
    item?.overagePolicy,
    item?.billingFrequency,
    item?.ratecardType,
    item?.orderType,
    item?.agreementType
  ].find((part) => includesAny(part, ['paid', 'commit', 'annual']))

  if (hasFreeSignal) {
    return ''
  }

  if (item?.isPayg === true) return 'PAYG 标记'
  if (item?.isIntentToPay === true && !hasFreeSignal) return '付费意向标记'

  if (hasPositiveValue(item, ['systemArrInLc', 'systemArrInSc', 'systemAtrArrInLc', 'systemAtrArrInSc', 'revisedArrInLc', 'revisedArrInSc'])) {
    return 'ARR 金额'
  }

  if (hasFreeSignal) return ''

  if (meaningfulPaymentValue(item?.paygPolicy) && includesAny(item.paygPolicy, ['payg', 'pay as you go'])) {
    return 'PAYG 付款策略'
  }

  if (hasPositiveValue(item, ['lineNetAmount', 'netUnitPrice'])) {
    return '订阅净价'
  }

  return paidText ? `订阅字段 ${paidText}` : ''
}

function flattenSubscriptionSignals(subscriptions = []) {
  return subscriptions.flatMap((subscription) => [
    subscription,
    ...(subscription.subscribedServices || []),
    ...(subscription.commitmentServices || [])
  ])
}

function errorMessage(error) {
  return error?.serviceCode || error?.code || error?.message || 'OCI 订阅接口不可用'
}

function ipv6Prefixes(resource) {
  return resource.ipv6CidrBlocks?.length ? resource.ipv6CidrBlocks : [resource.ipv6CidrBlock].filter(Boolean)
}

function availableSubnetPrefix(prefix, subnets) {
  // Oracle assigns a /56 to the VCN and a /64 to each subnet.
  const [base] = ipaddr.IPv6.parseCIDR(prefix)
  const used = new Set(subnets.flatMap(ipv6Prefixes).map(cidr => ipaddr.IPv6.parseCIDR(cidr)[0].toString()))
  for (let index = 0; index < 256; index++) {
    const parts = base.parts.slice()
    parts[3] = (parts[3] & 0xff00) | index
    const address = new ipaddr.IPv6(parts).toString()
    if (!used.has(address)) return address + '/64'
  }
  throw new Error('当前 VCN 没有可用的 IPv6 /64 子网前缀')
}

async function listPages(fetchPage) {
  const items = []
  const seen = new Set()
  let page
  do {
    const response = await fetchPage(page)
    items.push(...response.items)
    page = response.opcNextPage
    if (page && seen.has(page)) throw new Error('OCI 分页重复，请稍后重试')
    seen.add(page)
  } while (page)
  return items
}

export default class OracleProvider extends BaseComputeProvider {
  static providerName = 'oracle'
  static capabilities = [
    'rename_instance',
    'list_instance_vnics',
    'switch_ip',
    'switch_ipv6',
    'ipv6',
    'modify_config',
    'list_boot_volumes',
    'delete_boot_volume',
    'resize_boot_volume',
    'create_network',
    'allow_all_inbound_traffic'
  ]

  constructor(account) {
    super(account)
    const creds = account.credentials || {}

    this.configText = creds.configText || account.configText
    this.rawPrivateKeyText = creds.privateKeyText || account.privateKeyText
    this.profile = creds.profile || creds.configProfile || account.configProfile || 'DEFAULT'

    this.provider = null
    this.compartmentId = null
    this.computeClient = null
    this.networkClient = null
    this.blockClient = null
    this.identityClient = null
    this.monitoringClient = null
    this.usageClient = null
    this.limitsClient = null
    this.organizationSubscriptionClient = null
    this.subscriptionClient = null
    this.subscribedServiceClient = null
    this.regionId = null
    this._homeRegionId = null
    this._initPromise = null
    this._availabilityDomains = []
  }

  async _ensureInitialized() {
    if (this._initPromise) {
      await this._initPromise
      return
    }

    this._initPromise = (async () => {
      const sdk = await loadOciSdk()
      const { SimpleAuthenticationDetailsProvider, common, core, identity, monitoring, limits, onesubscription } = sdk

      const config = this._parseOciConfig(this.configText, this.profile)
      const privateKeyText = this._resolvePrivateKeyText(this.rawPrivateKeyText)
      this._assertFingerprintMatches(config.fingerprint, privateKeyText)
      this.regionId = config.region

      this.provider = new SimpleAuthenticationDetailsProvider(
        config.tenancy,
        config.user,
        config.fingerprint,
        privateKeyText,
        config.pass_phrase || null,
        common.Region.fromRegionId(config.region)
      )
      this.compartmentId = config.tenancy

      this.computeClient = new core.ComputeClient({ authenticationDetailsProvider: this.provider })
      this.networkClient = new core.VirtualNetworkClient({ authenticationDetailsProvider: this.provider })
      this.blockClient = new core.BlockstorageClient({ authenticationDetailsProvider: this.provider })
      this.identityClient = new identity.IdentityClient({ authenticationDetailsProvider: this.provider })
      this.monitoringClient = new monitoring.MonitoringClient({ authenticationDetailsProvider: this.provider })
      this.usageClient = sdk.usageapi?.UsageapiClient
        ? new sdk.usageapi.UsageapiClient({ authenticationDetailsProvider: this.provider }, {
          retryConfiguration: sdk.common.NoRetryConfigurationDetails
        })
        : null
      this.limitsClient = limits?.LimitsClient
        ? new limits.LimitsClient({ authenticationDetailsProvider: this.provider })
        : null
      this.organizationSubscriptionClient = onesubscription?.OrganizationSubscriptionClient
        ? new onesubscription.OrganizationSubscriptionClient({ authenticationDetailsProvider: this.provider })
        : null
      this.subscriptionClient = onesubscription?.SubscriptionClient
        ? new onesubscription.SubscriptionClient({ authenticationDetailsProvider: this.provider })
        : null
      this.subscribedServiceClient = onesubscription?.SubscribedServiceClient
        ? new onesubscription.SubscribedServiceClient({ authenticationDetailsProvider: this.provider })
        : null
    })()

    try {
      await this._initPromise
    } catch (err) {
      this._initPromise = null
      throw err
    }
  }

  async _listComputeLimitValues(name) {
    if (!this.limitsClient) {
      throw new Error('当前 OCI SDK 不支持 Limits 接口')
    }

    const response = await this.limitsClient.listLimitValues({
      compartmentId: this.compartmentId,
      serviceName: 'compute',
      name,
      limit: 100
    })

    return (response.items || [])
      .map((item) => ({
        name: item.name || name,
        value: Number(item.value),
        scopeType: item.scopeType || '',
        availabilityDomain: item.availabilityDomain || ''
      }))
      .filter((item) => item.name === name && Number.isFinite(item.value))
  }

  async _detectAccountTypeByLimitValues() {
    await this._ensureInitialized()

    const checkedLimits = []
    const errors = []

    for (const limitName of PAID_COMPUTE_CORE_LIMIT_NAMES) {
      try {
        const values = await this._listComputeLimitValues(limitName)
        checkedLimits.push(...values)
      } catch (error) {
        errors.push(`${limitName}: ${errorMessage(error)}`)
      }
    }

    if (checkedLimits.some((item) => item.value > 0)) {
      const positiveLimits = checkedLimits
        .filter((item) => item.value > 0)
        .map((item) => `${item.name}=${item.value}`)

      return {
        type: 'upgraded',
        label: '升级账户',
        reason: `Limits API 检测到付费 Compute 核心限额大于 0：${positiveLimits.join(', ')}`,
        source: 'oci-limits',
        checkedLimits
      }
    }

    if (checkedLimits.length) {
      return {
        type: 'free',
        label: '免费账户',
        reason: `Limits API 检测到付费 Compute 核心限额为 0：${[...new Set(checkedLimits.map((item) => item.name))].join(', ')}`,
        source: 'oci-limits',
        checkedLimits
      }
    }

    return {
      type: 'unknown',
      label: '未知',
      reason: errors.length ? `Limits API 未返回可用限额：${errors.join('；')}` : 'Limits API 未返回付费 Compute 核心限额',
      source: 'oci-limits',
      checkedLimits: []
    }
  }

  async _getHomeRegionId() {
    if (this._homeRegionId) return this._homeRegionId

    try {
      const response = await this.identityClient.listRegionSubscriptions({ tenancyId: this.compartmentId })
      const homeRegion = (response.items || []).find((item) => item.isHomeRegion)
      this._homeRegionId = homeRegion?.regionName || this.regionId
    } catch (_) {
      this._homeRegionId = this.regionId
    }

    return this._homeRegionId
  }

  async getBilling({ from, to } = {}) {
    const now = new Date()
    const start = from ? new Date(from) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const end = to ? new Date(to) : now
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
      throw new Error('Oracle 账单时间范围无效')
    }
    await this._ensureInitialized()
    if (!this.usageClient) throw new Error('当前 OCI SDK 不支持 Usage API')
    this.usageClient.regionId = await this._getHomeRegionId()
    const requestSummarizedUsagesDetails = {
      tenantId: this.compartmentId,
      timeUsageStarted: start,
      timeUsageEnded: end,
      granularity: 'DAILY',
      isAggregateByTime: true,
      queryType: 'COST',
      // OCI accepts at most four grouping keys. Currency is returned with cost.
      groupBy: ['service', 'skuName', 'resourceId', 'unit']
    }
    const items = []
    const seen = new Set()
    let page
    do {
      const response = await withBillingNetworkRetry(() => this.usageClient.requestSummarizedUsages({ requestSummarizedUsagesDetails, limit: 1000, page }))
      if (!Array.isArray(response.usageAggregation?.items)) throw new Error('Oracle 账单接口未返回明细列表')
      items.push(...response.usageAggregation.items)
      page = response.opcNextPage
      if (page && seen.has(page)) throw new Error('Oracle 账单分页重复，请稍后重试')
      seen.add(page)
    } while (page)
    const services = groupBillingRows(items.map((item) => ({
      service: item.service || item.skuName || '未知服务',
      meter: item.skuName || '',
      resource: item.resourceName || item.resourceId || '',
      region: item.region || (item.resourceId?.startsWith('ocid1.') ? item.resourceId.split('.')[3] : '') || '',
      amount: billingNumber(item.computedAmount ?? item.attributedCost),
      usage: billingNumber(item.computedQuantity ?? item.attributedUsage),
      unit: item.unit || '',
      currency: item.currency?.trim() || '',
      periodStart: item.timeUsageStarted?.toISOString?.() || item.timeUsageStarted || '',
      periodEnd: item.timeUsageEnded?.toISOString?.() || item.timeUsageEnded || ''
    })))
    return {
      provider: 'oracle',
      status: 'ok',
      ...billingTotals(services),
      services,
      checkedAt: new Date().toISOString()
    }
  }

  async _setSubscriptionClientsHomeRegion() {
    const homeRegionId = await this._getHomeRegionId()
    for (const client of [this.organizationSubscriptionClient, this.subscriptionClient, this.subscribedServiceClient]) {
      if (client && homeRegionId) client.regionId = homeRegionId
    }
    return homeRegionId
  }

  async _listOrganizationSubscriptions() {
    if (!this.organizationSubscriptionClient) {
      throw new Error('当前 OCI SDK 不支持订阅接口')
    }

    let page = undefined
    const items = []
    do {
      const response = await this.organizationSubscriptionClient.listOrganizationSubscriptions({
        compartmentId: this.compartmentId,
        limit: 50,
        page
      })
      items.push(...(response.items || []))
      page = response.opcNextPage
    } while (page)

    return items
  }

  async _listSubscriptionDetails(subscriptionId) {
    if (!this.subscriptionClient || !subscriptionId) return []

    try {
      const response = await this.subscriptionClient.listSubscriptions({
        compartmentId: this.compartmentId,
        subscriptionId,
        isCommitInfoRequired: true,
        limit: 50
      })

      console.log(response.items[0])
      return response.items || []
    } catch (_) {
      return []
    }
  }

  async _listSubscribedServices(subscriptionId) {
    if (!this.subscribedServiceClient || !subscriptionId) return []

    try {
      const response = await this.subscribedServiceClient.listSubscribedServices({
        compartmentId: this.compartmentId,
        subscriptionId,
        limit: 50
      })
      return response.items || []
    } catch (_) {
      return []
    }
  }

  _classifyAccountType(signals, source) {
    const freeContext = signals.some(hasFreeAccountSignal)
    const paidSignal = signals.map((signal) => paidEvidence(signal, { freeContext })).find(Boolean)
    if (paidSignal) {
      return {
        type: 'upgraded',
        label: '升级账户',
        reason: `OCI 订阅信息中检测到${paidSignal}`,
        source
      }
    }

    if (!signals.length || signals.some(hasFreeAccountSignal)) {
      return {
        type: 'free',
        label: '免费账户',
        reason: signals.length ? '订阅信息显示为免费额度/Universal Credits，且没有付款字段' : '订阅接口可访问，但没有返回付费订阅',
        source
      }
    }

    return {
      type: 'unknown',
      label: '未知',
      reason: '订阅接口有返回数据，但没有足够字段判断免费或升级',
      source
    }
  }

  async getAccountType() {
    await this._ensureInitialized()

    try {
      const limitResult = await this._detectAccountTypeByLimitValues()
      if (limitResult.type !== 'unknown') {
        return {
          ...limitResult,
          checkedAt: new Date().toISOString(),
          homeRegionId: await this._getHomeRegionId(),
          subscriptionCount: 0,
          subscriptionIds: [],
          serviceNames: []
        }
      }

      const homeRegionId = await this._setSubscriptionClientsHomeRegion()
      const organizationSubscriptions = await this._listOrganizationSubscriptions()
      const detailResults = await Promise.all(organizationSubscriptions.map(async (subscription) => {
        const [subscriptionDetails, subscribedServices] = await Promise.all([
          this._listSubscriptionDetails(subscription.id),
          this._listSubscribedServices(subscription.id)
        ])
        return [...subscriptionDetails, ...subscribedServices]
      }))

      const signals = [
        ...organizationSubscriptions,
        ...flattenSubscriptionSignals(detailResults.flat())
      ]

      const subscriptionType = this._classifyAccountType(signals, 'oci-onesubscription')
      if (subscriptionType.type === 'free') {
        return {
          ...subscriptionType,
          reason: `${limitResult.reason}；订阅兜底：${subscriptionType.reason}`,
          checkedAt: new Date().toISOString(),
          homeRegionId,
          subscriptionCount: organizationSubscriptions.length,
          subscriptionIds: organizationSubscriptions.map((item) => item.id).filter(Boolean),
          serviceNames: [...new Set(signals.map((item) => item.serviceName || item.product?.name).filter(Boolean))].slice(0, 5)
        }
      }

      return {
        type: 'unknown',
        label: '未知',
        reason: `${limitResult.reason}；订阅字段未作为升级依据`,
        source: 'oci-limits',
        checkedAt: new Date().toISOString(),
        homeRegionId,
        subscriptionCount: organizationSubscriptions.length,
        subscriptionIds: organizationSubscriptions.map((item) => item.id).filter(Boolean),
        serviceNames: [...new Set(signals.map((item) => item.serviceName || item.product?.name).filter(Boolean))].slice(0, 5)
      }
    } catch (error) {
      return {
        type: 'unknown',
        label: '未知',
        reason: errorMessage(error),
        source: 'oci-onesubscription',
        checkedAt: new Date().toISOString()
      }
    }
  }

  _parseOciConfig(text, profile) {
    if (!text) {
      throw new Error('Oracle Config 缺失')
    }

    const config = {}
    let currentProfile = null
    for (let line of text.split('\n')) {
      line = line.trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
      const profileMatch = line.match(/^\[(.*)\]$/)
      if (profileMatch) {
        currentProfile = profileMatch[1].trim()
        continue
      }
      if (currentProfile === profile) {
        const idx = line.indexOf('=')
        if (idx !== -1) {
          config[line.substring(0, idx).trim()] = line.substring(idx + 1).trim()
        }
      }
    }

    if (!config.user || !config.tenancy || !config.fingerprint || !config.region) {
      throw new Error('Oracle Config 解析失败：未找到有效凭证')
    }

    return config
  }

  _normalizePrivateKeyText(text) {
    if (!text) return text

    const normalized = String(text).replace(/\r\n/g, '\n').trim()
    const pemMatch = normalized.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)
    if (pemMatch) return pemMatch[0]

    const rsaPemMatch = normalized.match(/-----BEGIN RSA PRIVATE KEY-----[\s\S]*?-----END RSA PRIVATE KEY-----/)
    if (rsaPemMatch) return rsaPemMatch[0]

    return normalized
  }

  _resolvePrivateKeyText(privateKeyText) {
    const normalized = this._normalizePrivateKeyText(privateKeyText)
    if (normalized) return normalized

    throw new Error('Oracle private key 缺失')
  }

  _assertFingerprintMatches(expectedFingerprint, privateKeyText) {
    if (!expectedFingerprint || !privateKeyText) return

    const publicKeyDer = createPublicKey(privateKeyText).export({ type: 'spki', format: 'der' })
    const actualFingerprint = createHash('md5')
      .update(publicKeyDer)
      .digest('hex')
      .match(/.{1,2}/g)
      .join(':')

    if (actualFingerprint !== expectedFingerprint.toLowerCase()) {
      throw new Error(`Oracle API Key 不匹配：config fingerprint=${expectedFingerprint}，private key fingerprint=${actualFingerprint}`)
    }
  }

  async _getAvailabilityDomains() {
    await this._ensureInitialized()
    if (this._availabilityDomains.length) return this._availabilityDomains

    const res = await this.identityClient.listAvailabilityDomains({ compartmentId: this.compartmentId })
    this._availabilityDomains = res.items.map((item) => item.name)
    return this._availabilityDomains
  }

  async listInstanceVnics(instanceId) {
    await this._ensureInitialized()
    const attachments = await listPages(page => this.computeClient.listVnicAttachments({
      compartmentId: this.compartmentId, instanceId, page
    }))
    const attached = attachments.filter(item => item.lifecycleState === 'ATTACHED' && item.instanceId === instanceId)
    return Promise.all(attached.map(async item => {
      if (!item.vnicId) throw new Error('已挂载网卡缺少 VNIC ID')
      const { vnic } = await this.networkClient.getVnic({ vnicId: item.vnicId })
      if (vnic.id !== item.vnicId || (item.subnetId && vnic.subnetId && item.subnetId !== vnic.subnetId)) {
        throw new Error('网卡与挂载信息不匹配，请重新查询')
      }
      return {
        instanceId, vnicId: vnic.id, subnetId: vnic.subnetId || item.subnetId, isPrimary: Boolean(vnic.isPrimary),
        publicIps: [vnic.publicIp].filter(Boolean), privateIps: [vnic.privateIp].filter(Boolean),
        ipv6Addresses: vnic.ipv6Addresses || []
      }
    }))
  }

  async _getInstancePublicIps(instanceId) {
    const vnics = await this.listInstanceVnics(instanceId)
    return {
      publicIps: vnics.flatMap(item => item.publicIps),
      privateIps: vnics.flatMap(item => item.privateIps),
      ipv6s: vnics.flatMap(item => item.ipv6Addresses)
    }
  }

  async listInstances() {
    await this._ensureInitialized()
    const instances = await listPages(page => this.computeClient.listInstances({ compartmentId: this.compartmentId, page }))
    const active = instances.filter((item) => !['TERMINATED', 'TERMINATING'].includes(item.lifecycleState))

    return Promise.all(active.map(async (ins) => {
      let ips = { publicIps: [], privateIps: [], ipv6s: [] }
      try {
        ips = await this._getInstancePublicIps(ins.id)
      } catch (_) {
      }

      let networkUsage = { networkInBytes24h: null, networkOutBytes24h: null }
      if (ips.publicIps.length > 0) {
        try {
          networkUsage = await this._getRecentNetworkUsage(ins.id)
        } catch (_) {
        }
      }

      return OracleProvider.normalizeInstance(ins, { ...ips, ...networkUsage })
    }))
  }

  async getInstance(instanceId) {
    await this._ensureInitialized()
    const res = await this.computeClient.getInstance({ instanceId })
    let ips = { publicIps: [], privateIps: [], ipv6s: [] }
    try {
      ips = await this._getInstancePublicIps(instanceId)
    } catch (_) {
    }

    let networkUsage = { networkInBytes24h: null, networkOutBytes24h: null }
    if (ips.publicIps.length > 0) {
      try {
        networkUsage = await this._getRecentNetworkUsage(instanceId)
      } catch (_) {
      }
    }

    return OracleProvider.normalizeInstance(res.instance, { ...ips, ...networkUsage })
  }

  _sumCumulativeDatapoints(items = []) {
    const datapoints = items
      .flatMap((item) => item.aggregatedDatapoints || [])
      .map((point) => ({
        timestamp: new Date(point.timestamp).getTime(),
        value: Number(point.value)
      }))
      .filter((point) => Number.isFinite(point.timestamp) && Number.isFinite(point.value))
      .sort((left, right) => left.timestamp - right.timestamp)

    if (!datapoints.length) return null
    if (datapoints.length === 1) return Math.max(datapoints[0].value, 0)

    let total = 0
    let previousValue = datapoints[0].value

    for (let index = 1; index < datapoints.length; index += 1) {
      const currentValue = datapoints[index].value
      total += currentValue >= previousValue ? currentValue - previousValue : Math.max(currentValue, 0)
      previousValue = currentValue
    }

    return total
  }

  _sumMetricDatapoints(items = []) {
    const values = items
      .flatMap((item) => item.aggregatedDatapoints || [])
      .map((point) => Number(point.value))
      .filter(Number.isFinite)

    if (!values.length) return null
    return values.reduce((sum, value) => sum + Math.max(0, value), 0)
  }

  async _queryComputeAgentNetworkMetric(instanceId, metricName, options = {}) {
    const endTime = options.endTime ? new Date(options.endTime) : new Date()
    const startTime = options.startTime ? new Date(options.startTime) : new Date(endTime.getTime() - 24 * 60 * 60 * 1000)
    const interval = options.interval || '5m'
    const resolution = options.resolution || interval
    const response = await this.monitoringClient.summarizeMetricsData({
      compartmentId: this.compartmentId,
      summarizeMetricsDataDetails: {
        namespace: 'oci_computeagent',
        query: `${metricName}[${interval}]{resourceId = \"${instanceId}\"}.max()`,
        startTime,
        endTime,
        resolution
      }
    })

    return this._sumCumulativeDatapoints(response.items || [])
  }

  async _queryVnicNetworkMetric(vnicId, metricName, options = {}) {
    const endTime = options.endTime ? new Date(options.endTime) : new Date()
    const startTime = options.startTime ? new Date(options.startTime) : new Date(endTime.getTime() - 24 * 60 * 60 * 1000)
    const interval = options.interval || '1h'
    const resolution = options.resolution || interval
    const response = await this.monitoringClient.summarizeMetricsData({
      compartmentId: this.compartmentId,
      summarizeMetricsDataDetails: {
        namespace: 'oci_vcn',
        query: `${metricName}[${interval}]{resourceId = \"${vnicId}\"}.sum()`,
        startTime,
        endTime,
        resolution
      }
    })

    return this._sumMetricDatapoints(response.items || [])
  }

  async _getInstanceVnicIds(instanceId) {
    const vnics = await this.computeClient.listVnicAttachments({ compartmentId: this.compartmentId, instanceId })
    return (vnics.items || [])
      .filter((item) => item.vnicId && item.lifecycleState !== 'DETACHED')
      .map((item) => item.vnicId)
  }

  async _getVnicNetworkUsage(vnicIds = [], options = {}) {
    let inBytes = 0
    let outBytes = 0
    let hasInBytes = false
    let hasOutBytes = false

    for (const vnicId of vnicIds) {
      const [vnicInBytes, vnicOutBytes] = await Promise.all([
        this._queryVnicNetworkMetric(vnicId, 'VnicFromNetworkBytes', options),
        this._queryVnicNetworkMetric(vnicId, 'VnicToNetworkBytes', options)
      ])

      if (Number.isFinite(Number(vnicInBytes))) {
        inBytes += Number(vnicInBytes)
        hasInBytes = true
      }
      if (Number.isFinite(Number(vnicOutBytes))) {
        outBytes += Number(vnicOutBytes)
        hasOutBytes = true
      }
    }

    return {
      inBytes: hasInBytes ? inBytes : null,
      outBytes: hasOutBytes ? outBytes : null
    }
  }

  async _queryRecentNetworkMetric(instanceId, metricName) {
    return this._queryComputeAgentNetworkMetric(instanceId, metricName, {
      interval: '5m',
      resolution: '5m'
    })
  }

  async _getRecentNetworkUsage(instanceId) {
    const vnicIds = await this._getInstanceVnicIds(instanceId)
    let usage = { inBytes: null, outBytes: null }

    if (vnicIds.length) {
      try {
        usage = await this._getVnicNetworkUsage(vnicIds, {
          interval: '1h',
          resolution: '1h'
        })
      } catch (_) {
      }
    }

    if (usage.inBytes === null && usage.outBytes === null) {
      const [computeAgentInBytes, computeAgentOutBytes] = await Promise.all([
        this._queryRecentNetworkMetric(instanceId, 'NetworksBytesIn'),
        this._queryRecentNetworkMetric(instanceId, 'NetworksBytesOut')
      ])
      usage = { inBytes: computeAgentInBytes, outBytes: computeAgentOutBytes }
    }

    return {
      networkInBytes24h: Number.isFinite(Number(usage.inBytes)) ? Number(usage.inBytes) : null,
      networkOutBytes24h: Number.isFinite(Number(usage.outBytes)) ? Number(usage.outBytes) : null
    }
  }

  async getNetworkUsage(instanceIds = [], options = {}) {
    await this._ensureInitialized()
    const usageMap = new Map()

    for (const instanceId of instanceIds) {
      try {
        const vnicIds = await this._getInstanceVnicIds(instanceId)
        let usage = { inBytes: null, outBytes: null }

        if (vnicIds.length) {
          try {
            usage = await this._getVnicNetworkUsage(vnicIds, {
              startTime: options.startTime,
              endTime: options.endTime,
              interval: options.interval || '1h',
              resolution: options.resolution || '1h'
            })
          } catch (_) {
          }
        }

        if (usage.inBytes === null && usage.outBytes === null) {
          const [computeAgentInBytes, computeAgentOutBytes] = await Promise.all([
            this._queryComputeAgentNetworkMetric(instanceId, 'NetworksBytesIn', {
              startTime: options.startTime,
              endTime: options.endTime,
              interval: options.interval || '1h',
              resolution: options.resolution || '1h'
            }),
            this._queryComputeAgentNetworkMetric(instanceId, 'NetworksBytesOut', {
              startTime: options.startTime,
              endTime: options.endTime,
              interval: options.interval || '1h',
              resolution: options.resolution || '1h'
            })
          ])
          usage = { inBytes: computeAgentInBytes, outBytes: computeAgentOutBytes }
        }

        usageMap.set(instanceId, usage)
      } catch (_) {
        usageMap.set(instanceId, { inBytes: null, outBytes: null })
      }
    }

    return usageMap
  }

  async createInstance(params) {
    await this._ensureInitialized()
    const { shape = 'VM.Standard.A1.Flex', ocpus = 1, memoryGb = 6, rootPassword } = params

    validateOracleInstancePassword(rootPassword)

    const ads = await this._getAvailabilityDomains()
    if (!ads.length) throw new Error('无法获取可用区')

    const imgRes = await this.computeClient.listImages({
      compartmentId: this.compartmentId,
      limit: 3,
      operatingSystem: 'Canonical Ubuntu',
      operatingSystemVersion: '24.04',
      shape,
      sortOrder: 'DESC',
      sortBy: 'TIMECREATED'
    })
    if (!imgRes.items.length) throw new Error('未找到可用镜像')
    const imageId = imgRes.items[0].id

    const subnetRes = await this.networkClient.listSubnets({ compartmentId: this.compartmentId })
    const subnetId = subnetRes.items.find((item) => !item.prohibitInternetIngress && !item.prohibitPublicIpOnVnic)?.id
    if (!subnetId) throw new Error('未找到可用公网子网，请先在 OCI 控制台创建')

    const ad = ads[Math.floor(Math.random() * ads.length)]
    const cloudInit = Buffer.from(`#cloud-config\nchpasswd:\n  list: |\n    root:${rootPassword}\n  expire: false\nssh_pwauth: true\nruncmd:\n  - sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication yes/g' /etc/ssh/sshd_config\n  - sed -i 's/^#*PermitRootLogin.*/PermitRootLogin yes/g' /etc/ssh/sshd_config\n  - systemctl restart sshd\n`).toString('base64')

    const details = {
      compartmentId: this.compartmentId,
      availabilityDomain: ad,
      imageId,
      subnetId,
      shape,
      metadata: { user_data: cloudInit },
      createVnicDetails: { assignPublicIp: true },
      displayName: 'Instance_' + Math.random().toString(36).substring(7)
    }
    if (shape.includes('Flex')) {
      details.shapeConfig = { ocpus, memoryInGBs: memoryGb }
    }

    const res = await this.computeClient.launchInstance({ launchInstanceDetails: details })
    return { instanceId: res.instance.id, displayName: res.instance.displayName }
  }

  async renameInstance(instanceId, displayName) {
    await this._ensureInitialized()
    const res = await this.computeClient.updateInstance({
      instanceId,
      updateInstanceDetails: { displayName }
    })
    return { instanceId, displayName, requestId: res.opcRequestId }
  }

  async deleteInstance(instanceId) {
    await this._ensureInitialized()
    const res = await this.computeClient.terminateInstance({ instanceId })
    return { requestId: res.opcRequestId }
  }

  async instanceAction(instanceId, action) {
    await this._ensureInitialized()
    const actionMap = {
      START: 'START',
      STOP: 'STOP',
      REBOOT: 'SOFTRESET',
      HARD_REBOOT: 'RESET'
    }
    const ociAction = actionMap[action] || action
    const res = await this.computeClient.instanceAction({ instanceId, action: ociAction })
    return { requestId: res.opcRequestId }
  }

  _resolveSwitchIpTypes(options = {}) {
    const ipTypes = Array.isArray(options.ipTypes) && options.ipTypes.length ? options.ipTypes : ['ipv4']
    return {
      switchIpv4: ipTypes.includes('ipv4'),
      switchIpv6: ipTypes.includes('ipv6')
    }
  }

  async _resolveVnic(instanceId, { vnicId, expectedPublicIpv4, requireUnique } = {}) {
    const vnics = await this.listInstanceVnics(instanceId)
    const matches = vnics.filter(item => (!vnicId || item.vnicId === vnicId) &&
      (!expectedPublicIpv4 || item.publicIps.includes(expectedPublicIpv4)))
    if (!matches.length) throw new Error('找不到符合实例、网卡和公网 IPv4 条件的已挂载 VNIC')
    if (matches.length === 1) return matches[0]
    // Existing web actions without selectors target the primary interface.
    if (!requireUnique && !vnicId && !expectedPublicIpv4) {
      const primary = matches.filter(item => item.isPrimary)
      if (primary.length === 1) return primary[0]
    }
    throw new Error('匹配到多个 VNIC，请指定唯一的 vnicId 或 expectedPublicIpv4')
  }

  async _ensureVnicIpv6Ready(vnic, { allowNetworkSetup = true } = {}) {
    const { subnetId, instanceId, vnicId } = vnic
    if (!subnetId) throw new Error('目标网卡未绑定子网')
    const subnetRes = await this.networkClient.getSubnet({ subnetId })
    if (ipv6Prefixes(subnetRes.subnet).length) return vnic
    if (!allowNetworkSetup) throw new Error('子网尚未启用 IPv6，允许修改共享 VCN 和子网时可传入 allowNetworkSetup: true')
    const vcnId = subnetRes.subnet.vcnId

    let vcnRes = await this.networkClient.getVcn({ vcnId })
    if (!ipv6Prefixes(vcnRes.vcn).length) {
      await this.networkClient.addIpv6VcnCidr({ vcnId, ifMatch: vcnRes.etag, addVcnIpv6CidrDetails: { isOracleGuaAllocationEnabled: true } })
      for (let i = 0; i < 10; i++) {
        vcnRes = await this.networkClient.getVcn({ vcnId })
        if (ipv6Prefixes(vcnRes.vcn).length && vcnRes.vcn.lifecycleState !== 'UPDATING') break
        await new Promise(resolve => setTimeout(resolve, 1500))
      }
    }
    const prefix = ipv6Prefixes(vcnRes.vcn).find(cidr => cidr.endsWith('/56'))
    if (!prefix || vcnRes.vcn.lifecycleState === 'UPDATING') throw new Error('VCN 的 IPv6 /56 前缀尚未就绪，请检查网络后重试')
    const subnets = await listPages(page => this.networkClient.listSubnets({
      compartmentId: subnetRes.subnet.compartmentId || this.compartmentId, vcnId, page
    }))
    await this.networkClient.updateSubnet({
      subnetId, ifMatch: subnetRes.etag, updateSubnetDetails: { ipv6CidrBlock: availableSubnetPrefix(prefix, subnets) }
    })
    for (let i = 0; i < 10; i++) {
      const { subnet } = await this.networkClient.getSubnet({ subnetId })
      if (ipv6Prefixes(subnet).length && subnet.lifecycleState !== 'UPDATING') {
        // Enabling a shared network may take several seconds. Recheck the
        // original attachment and address before making a VNIC change.
        const current = await this._resolveVnic(instanceId, { vnicId })
        if (current.subnetId !== subnetId || current.publicIps[0] !== vnic.publicIps[0]) {
          throw new Error('启用 IPv6 期间网卡子网或公网 IPv4 已变化，请重新查询')
        }
        return current
      }
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
    throw new Error('子网 IPv6 前缀尚未就绪，请检查网络后重试')
  }

  async _switchIpv4({ vnicId, publicIps }) {
    const vnicDetails = await this.networkClient.getVnic({ vnicId })
    const oldIp = vnicDetails.vnic.publicIp
    if ((oldIp || null) !== (publicIps[0] || null)) throw new Error('公网 IPv4 已变化，请重新核对网卡')
    const privateIps = await listPages(page => this.networkClient.listPrivateIps({ vnicId, page }))
    const privateIpId = privateIps.find(item => item.isPrimary && item.vnicId === vnicId)?.id
    if (!privateIpId) throw new Error('找不到目标网卡的主私网 IP')

    if (oldIp) {
      const pubRes = await this.networkClient.getPublicIpByIpAddress({
        getPublicIpByIpAddressDetails: { ipAddress: oldIp }
      })
      if (pubRes.publicIp.privateIpId !== privateIpId && pubRes.publicIp.assignedEntityId !== privateIpId) {
        throw new Error('公网 IPv4 与目标网卡主私网 IP 不匹配')
      }
      await this.networkClient.deletePublicIp({ publicIpId: pubRes.publicIp.id, ifMatch: pubRes.etag })
    }

    const newIpRes = await this.networkClient.createPublicIp({
      createPublicIpDetails: {
        compartmentId: this.compartmentId,
        displayName: 'PublicIP_' + Math.random().toString(36).substring(7),
        lifetime: 'EPHEMERAL',
        privateIpId
      }
    })

    return {
      newIpv4: newIpRes.publicIp.ipAddress,
      oldIpv4: oldIp || null
    }
  }

  async _switchIpv6(vnicAttachment) {
    const addresses = await listPages(page => this.networkClient.listIpv6s({ vnicId: vnicAttachment.vnicId, page }))
    const existingIpv6s = addresses.filter(item => item.lifecycleState !== 'TERMINATED')
    // Never discard working addresses to retry a failed allocation.
    const { ipv6: newIpv6 } = await this.networkClient.createIpv6({
      createIpv6Details: { vnicId: vnicAttachment.vnicId }
    })
    if (!newIpv6?.id || !newIpv6.ipAddress) throw new Error('未确认新 IPv6 地址，保留原有地址')
    for (const item of existingIpv6s) {
      if (item.id !== newIpv6.id) {
        await this.networkClient.deleteIpv6({ ipv6Id: item.id })
      }
    }

    return {
      newIpv6: newIpv6.ipAddress,
      oldIpv6: existingIpv6s[0]?.ipAddress || null,
      oldIpv6s: existingIpv6s.map((item) => item.ipAddress).filter(Boolean)
    }
  }

  async switchPublicIp(instanceId, options = {}) {
    await this._ensureInitialized()
    const { switchIpv4, switchIpv6 } = this._resolveSwitchIpTypes(options)
    const vnicAttachment = await this._resolveVnic(instanceId, options)
    const result = { switchedTypes: [], vnicId: vnicAttachment.vnicId }
    if (switchIpv6) await this._ensureVnicIpv6Ready(vnicAttachment, options)

    if (switchIpv4) {
      Object.assign(result, await this._switchIpv4(vnicAttachment))
      result.switchedTypes.push('ipv4')
    }

    if (switchIpv6) {
      Object.assign(result, await this._switchIpv6(vnicAttachment))
      result.switchedTypes.push('ipv6')
    }

    return {
      ...result,
      newIp: result.newIpv4 || result.newIpv6 || null,
      oldIp: result.oldIpv4 || result.oldIpv6 || null
    }
  }

  async addIpv6(instanceId, options = {}) {
    let vnic = await this._resolveVnic(instanceId, options)
    if (options.allowAdditional !== false || !vnic.ipv6Addresses.length) {
      vnic = await this._ensureVnicIpv6Ready(vnic, options)
    }
    const { vnicId, ipv6Addresses } = vnic
    if (options.allowAdditional === false && ipv6Addresses.length) {
      return { vnicId, ipAddress: ipv6Addresses[0], created: false }
    }
    const { ipv6 } = await this.networkClient.createIpv6({ createIpv6Details: { vnicId } })
    if (!ipv6?.ipAddress) throw new Error('未确认新 IPv6 地址，请重新查询目标网卡')
    return { vnicId, ipAddress: ipv6.ipAddress, created: true }
  }

  async modifyInstanceConfig(instanceId, config) {
    await this._ensureInitialized()
    const { ocpus, memoryInGBs, memoryGb } = config
    await this.computeClient.updateInstance({
      instanceId,
      updateInstanceDetails: { shapeConfig: { ocpus: Number(ocpus), memoryInGBs: Number(memoryInGBs || memoryGb) } }
    })
    return { success: true }
  }

  async listBootVolumes() {
    await this._ensureInitialized()
    const volumes = await listPages(page => this.blockClient.listBootVolumes({ compartmentId: this.compartmentId, page }))
    return volumes.map((item) => ({
      id: item.id,
      displayName: item.displayName,
      sizeInGBs: item.sizeInGBs,
      state: item.lifecycleState,
      timeCreated: item.timeCreated
    }))
  }

  async deleteBootVolume(bootVolumeId) {
    await this._ensureInitialized()
    const bvRes = await this.blockClient.getBootVolume({ bootVolumeId })
    const attachmentsRes = await this.computeClient.listBootVolumeAttachments({
      availabilityDomain: bvRes.bootVolume.availabilityDomain,
      compartmentId: this.compartmentId,
      bootVolumeId
    })

    for (const att of attachmentsRes.items) {
      if (!['DETACHED', 'DETACHING'].includes(att.lifecycleState)) {
        await this.computeClient.detachBootVolume({ bootVolumeAttachmentId: att.id })
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 5000))
    await this.blockClient.deleteBootVolume({ bootVolumeId })
    return { success: true }
  }

  async resizeBootVolume(bootVolumeId, sizeInGBs) {
    await this._ensureInitialized()

    const nextSizeInGBs = Number(sizeInGBs)
    if (!Number.isInteger(nextSizeInGBs) || nextSizeInGBs <= 0) {
      throw new Error('引导卷容量必须是大于 0 的整数 GB')
    }

    const currentRes = await this.blockClient.getBootVolume({ bootVolumeId })
    const currentSizeInGBs = Number(currentRes.bootVolume.sizeInGBs)
    if (Number.isFinite(currentSizeInGBs) && nextSizeInGBs <= currentSizeInGBs) {
      throw new Error(`引导卷容量必须大于当前容量 ${currentSizeInGBs} GB`)
    }

    const res = await this.blockClient.updateBootVolume({
      bootVolumeId,
      updateBootVolumeDetails: { sizeInGBs: nextSizeInGBs }
    })

    return {
      success: true,
      requestId: res.opcRequestId,
      bootVolume: {
        id: res.bootVolume.id,
        displayName: res.bootVolume.displayName,
        sizeInGBs: res.bootVolume.sizeInGBs,
        state: res.bootVolume.lifecycleState,
        timeCreated: res.bootVolume.timeCreated
      }
    }
  }

  async allowAllInboundTraffic(instanceId, options = {}) {
    const { vnicId, subnetId } = await this._resolveVnic(instanceId, options)
    if (!subnetId) throw new Error('目标网卡未绑定子网')
    const subnetRes = await this.networkClient.getSubnet({ subnetId })

    for (const slId of subnetRes.subnet.securityListIds || []) {
      const slRes = await this.networkClient.getSecurityList({ securityListId: slId })
      const sl = slRes.securityList
      sl.ingressSecurityRules.push(
        { protocol: 'all', source: '0.0.0.0/0', sourceType: 'CIDR_BLOCK' },
        { protocol: 'all', source: '::/0', sourceType: 'CIDR_BLOCK' }
      )
      sl.egressSecurityRules.push(
        { protocol: 'all', destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK' },
        { protocol: 'all', destination: '::/0', destinationType: 'CIDR_BLOCK' }
      )
      await this.networkClient.updateSecurityList({
        securityListId: slId,
        updateSecurityListDetails: {
          ingressSecurityRules: sl.ingressSecurityRules,
          egressSecurityRules: sl.egressSecurityRules
        }
      })
    }

    return { success: true, vnicId }
  }

  async createNetwork() {
    await this._ensureInitialized()
    const vcnRes = await this.networkClient.createVcn({
      createVcnDetails: {
        compartmentId: this.compartmentId,
        displayName: 'VCN_' + Math.random().toString(36).substring(7),
        cidrBlock: '10.0.0.0/16'
      }
    })
    const vcnId = vcnRes.vcn.id
    await new Promise((resolve) => setTimeout(resolve, 3000))

    const igRes = await this.networkClient.createInternetGateway({
      createInternetGatewayDetails: {
        compartmentId: this.compartmentId,
        vcnId,
        isEnabled: true,
        displayName: 'IG_' + Math.random().toString(36).substring(7)
      }
    })

    const rtRes = await this.networkClient.listRouteTables({ compartmentId: this.compartmentId, vcnId })
    await this.networkClient.updateRouteTable({
      rtId: rtRes.items[0].id,
      updateRouteTableDetails: {
        routeRules: [
          { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', routeType: 'STATIC', networkEntityId: igRes.internetGateway.id },
          { destination: '::/0', destinationType: 'CIDR_BLOCK', routeType: 'STATIC', networkEntityId: igRes.internetGateway.id }
        ]
      }
    })

    const slRes = await this.networkClient.listSecurityLists({ compartmentId: this.compartmentId, vcnId })
    await this.networkClient.updateSecurityList({
      securityListId: slRes.items[0].id,
      updateSecurityListDetails: {
        ingressSecurityRules: [
          { protocol: 'all', source: '0.0.0.0/0', sourceType: 'CIDR_BLOCK' },
          { protocol: 'all', source: '::/0', sourceType: 'CIDR_BLOCK' }
        ],
        egressSecurityRules: [
          { protocol: 'all', destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK' },
          { protocol: 'all', destination: '::/0', destinationType: 'CIDR_BLOCK' }
        ]
      }
    })

    const dhcpRes = await this.networkClient.listDhcpOptions({ compartmentId: this.compartmentId, vcnId })
    const ads = await this._getAvailabilityDomains()
    const subnetRes = await this.networkClient.createSubnet({
      createSubnetDetails: {
        vcnId,
        dhcpOptionsId: dhcpRes.items[0].id,
        routeTableId: rtRes.items[0].id,
        securityListIds: [slRes.items[0].id],
        availabilityDomain: ads[0],
        compartmentId: this.compartmentId,
        cidrBlock: '10.0.1.0/24',
        displayName: 'Subnet_' + Math.random().toString(36).substring(7)
      }
    })

    return { subnetId: subnetRes.subnet.id, vcnId }
  }

  static normalizeInstance(raw, details = {}) {
    return {
      id: raw.id,
      displayName: raw.displayName,
      state: raw.lifecycleState,
      publicIps: details.publicIps || [],
      privateIps: details.privateIps || [],
      ipv6Addresses: details.ipv6s || [],
      region: raw.region,
      zone: raw.availabilityDomain,
      shape: raw.shape,
      cpu: raw.shapeConfig?.ocpus,
      memoryGb: raw.shapeConfig?.memoryInGBs,
      networkInBytes24h: Number.isFinite(Number(details.networkInBytes24h)) ? Number(details.networkInBytes24h) : null,
      networkOutBytes24h: Number.isFinite(Number(details.networkOutBytes24h)) ? Number(details.networkOutBytes24h) : null,
      provider: 'oracle',
      timeCreated: raw.timeCreated,
      raw
    }
  }
}
