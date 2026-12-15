import {
  EC2Client,
  CreateTagsCommand,
  DescribeInstancesCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  RebootInstancesCommand,
  DescribeAddressesCommand,
  AllocateAddressCommand,
  AssociateAddressCommand,
  AssignIpv6AddressesCommand,
  ReleaseAddressCommand,
  DescribeImagesCommand,
  AuthorizeSecurityGroupIngressCommand,
  DescribeKeyPairsCommand,
  UnassignIpv6AddressesCommand
} from '@aws-sdk/client-ec2'
import BaseComputeProvider from './BaseComputeProvider.mjs'
import { billingNumber, billingTotals, groupBillingRows } from '../../utils/billing.mjs'
import { validateAwsInstancePassword } from '../../utils/instancePassword.mjs'

let awsSdkPromise = null

function isAssociated(address) {
  return Boolean(address.AssociationId || address.NetworkInterfaceId || address.InstanceId || address.PrivateIpAddress)
}

function interfaceIps(nic) {
  const entries = nic.PrivateIpAddresses || []
  const unique = values => [...new Set(values.filter(Boolean))]
  return {
    publicIps: unique([nic.Association?.PublicIp, ...entries.map(item => item.Association?.PublicIp)]),
    privateIps: unique([nic.PrivateIpAddress, ...entries.map(item => item.PrivateIpAddress)]),
    ipv6Addresses: unique((nic.Ipv6Addresses || []).map(item => item.Ipv6Address))
  }
}

async function loadAwsSdk() {
  if (!awsSdkPromise) {
    awsSdkPromise = import('aws-sdk').then((mod) => mod.default || mod)
  }
  return awsSdkPromise
}

export default class AwsProvider extends BaseComputeProvider {
  static providerName = 'aws'
  static capabilities = ['elastic_ip', 'switch_ip', 'switch_ipv6', 'security_groups', 'allow_all_inbound_traffic', 'rename_instance', 'list_instance_vnics']

  constructor(account) {
    super(account)
    const { accessKeyId, secretAccessKey, region = 'ap-southeast-1' } = account.credentials || {}
    this.client = new EC2Client({
      region,
      credentials: { accessKeyId, secretAccessKey }
    })
    this.cloudWatchCredentials = { accessKeyId, secretAccessKey }
    this.cloudWatch = null
    this._cloudWatchPromise = null
    this.region = region
  }

  async listInstances() {
    const data = await this.client.send(new DescribeInstancesCommand({}))
    const instances = data.Reservations.flatMap(r =>
      r.Instances.map(i => AwsProvider.normalizeInstance(i, this.region))
    )
    return this._attachNetworkUsage(instances)
  }

  async getBilling({ from, to } = {}) {
    const now = new Date()
    const start = from ? new Date(from) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const end = to ? new Date(to) : now
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
      throw new Error('AWS 账单时间范围无效')
    }
    const awsSdk = await loadAwsSdk()
    const costExplorer = new awsSdk.CostExplorer({
      region: 'us-east-1',
      credentials: this.cloudWatchCredentials,
      httpOptions: { connectTimeout: 10000, timeout: 30000 },
      maxRetries: 1
    })
    const request = {
      TimePeriod: { Start: start.toISOString().slice(0, 10), End: end.toISOString().slice(0, 10) },
      Granularity: 'DAILY',
      Metrics: ['UnblendedCost', 'UsageQuantity'],
      GroupBy: [
        { Type: 'DIMENSION', Key: 'SERVICE' },
        { Type: 'DIMENSION', Key: 'USAGE_TYPE' }
      ]
    }
    const periods = []
    const seen = new Set()
    let nextToken
    do {
      const result = await costExplorer.getCostAndUsage({ ...request, NextPageToken: nextToken }).promise()
      if (!Array.isArray(result.ResultsByTime)) throw new Error('AWS 未返回账单数据')
      periods.push(...result.ResultsByTime)
      nextToken = result.NextPageToken
      if (nextToken && seen.has(nextToken)) throw new Error('AWS 账单分页重复，请稍后重试')
      seen.add(nextToken)
    } while (nextToken)
    const services = groupBillingRows(periods.flatMap((period) =>
      (period.Groups || []).map((group) => ({
        service: group.Keys?.[0] || '未知服务',
        meter: group.Keys?.[1] || '',
        amount: billingNumber(group.Metrics?.UnblendedCost?.Amount),
        usage: billingNumber(group.Metrics?.UsageQuantity?.Amount),
        unit: group.Metrics?.UsageQuantity?.Unit || '',
        currency: group.Metrics?.UnblendedCost?.Unit || '',
        periodStart: period.TimePeriod?.Start || null,
        periodEnd: period.TimePeriod?.End || null,
        periodEndExclusive: true
      }))
    ))
    return {
      provider: 'aws',
      status: 'ok',
      ...billingTotals(services),
      estimated: periods.some(period => period.Estimated),
      services,
      checkedAt: new Date().toISOString()
    }
  }

  async _describeInstance(instanceId) {
    const data = await this.client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }))
    const ins = data.Reservations?.[0]?.Instances?.[0]
    if (!ins || ins.InstanceId !== instanceId) throw new Error('实例不存在: ' + instanceId)
    return ins
  }

  async listInstanceVnics(instanceId) {
    const ins = await this._describeInstance(instanceId)
    return (ins.NetworkInterfaces || []).map(nic => ({
      instanceId, vnicId: nic.NetworkInterfaceId, subnetId: nic.SubnetId,
      isPrimary: nic.Attachment?.DeviceIndex === 0, ...interfaceIps(nic)
    }))
  }

  async getInstance(instanceId) {
    const ins = await this._describeInstance(instanceId)
    const [instance] = await this._attachNetworkUsage([AwsProvider.normalizeInstance(ins, this.region)])
    return instance
  }

  async createInstance(params) {
    const { instanceType = 't2.micro', imageId, rootPassword } = params
    validateAwsInstancePassword(rootPassword)

    let finalImageId = imageId
    if (!finalImageId) {
      const imgCmd = new DescribeImagesCommand({
        Owners: ['amazon'],
        Filters: [
          { Name: 'name', Values: ['amzn2-ami-hvm-*-x86_64-gp2'] },
          { Name: 'state', Values: ['available'] }
        ]
      })
      const imgRes = await this.client.send(imgCmd)
      const sorted = imgRes.Images.sort((a, b) => new Date(b.CreationDate) - new Date(a.CreationDate))
      if (!sorted.length) throw new Error('未找到可用 AMI')
      finalImageId = sorted[0].ImageId
    }

    const encodedPassword = Buffer.from(`ec2-user:${rootPassword}\n`).toString('base64')
    const userDataScript = `#!/bin/bash\nprintf '%s' '${encodedPassword}' | base64 --decode | chpasswd\nsed -i 's/^PasswordAuthentication no/PasswordAuthentication yes/' /etc/ssh/sshd_config\nsystemctl restart sshd`

    const res = await this.client.send(new RunInstancesCommand({
      ImageId: finalImageId,
      InstanceType: instanceType,
      UserData: Buffer.from(userDataScript).toString('base64'),
      MinCount: 1, MaxCount: 1
    }))

    const ins = res.Instances[0]
    return { instanceId: ins.InstanceId, displayName: ins.InstanceId }
  }

  async renameInstance(instanceId, displayName) {
    await this.client.send(new CreateTagsCommand({
      Resources: [instanceId],
      Tags: [{ Key: 'Name', Value: displayName }]
    }))
    return { instanceId, displayName }
  }

  async deleteInstance(instanceId) {
    await this.client.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }))
    return { instanceId }
  }

  async instanceAction(instanceId, action) {
    switch (action) {
      case 'START':
        await this.client.send(new StartInstancesCommand({ InstanceIds: [instanceId] }))
        break
      case 'STOP':
        await this.client.send(new StopInstancesCommand({ InstanceIds: [instanceId] }))
        break
      case 'REBOOT':
      case 'HARD_REBOOT':
        await this.client.send(new RebootInstancesCommand({ InstanceIds: [instanceId] }))
        break
      default:
        throw new Error('不支持的操作: ' + action)
    }
    return { instanceId, action }
  }

  _resolveSwitchIpTypes(options = {}) {
    const ipTypes = Array.isArray(options.ipTypes) && options.ipTypes.length ? options.ipTypes : ['ipv4']
    return {
      switchIpv4: ipTypes.includes('ipv4'),
      switchIpv6: ipTypes.includes('ipv6')
    }
  }

  _getPrimaryNetworkInterface(instance) {
    const interfaces = instance.NetworkInterfaces || []
    return interfaces.find((item) => item.Attachment?.DeviceIndex === 0) || interfaces[0] || null
  }

  async _switchIpv4(instanceId, instance) {
    const nic = this._getPrimaryNetworkInterface(instance)
    // Find the current elastic IP associated to the instance
    const addrs = await this.client.send(new DescribeAddressesCommand({}))
    const oldAddr = addrs.Addresses.find(a => a.NetworkInterfaceId === nic.NetworkInterfaceId &&
      a.PrivateIpAddress === nic.PrivateIpAddress && a.PublicIp === instance.PublicIpAddress)
    const oldIpv4 = oldAddr?.PublicIp || instance?.PublicIpAddress || null

    // Allocate new
    const alloc = await this.client.send(new AllocateAddressCommand({ Domain: 'vpc' }))
    const newAllocationId = alloc.AllocationId
    const newPublicIp = alloc.PublicIp

    // Associate
    await this.client.send(new AssociateAddressCommand({ NetworkInterfaceId: nic.NetworkInterfaceId, AllocationId: newAllocationId }))

    // Release old
    if (oldAddr?.AllocationId) {
      await this.client.send(new ReleaseAddressCommand({ AllocationId: oldAddr.AllocationId }))
    }

    return { newIpv4: newPublicIp, oldIpv4 }
  }

  async _switchIpv6(instance) {
    const networkInterface = this._getPrimaryNetworkInterface(instance)
    if (!networkInterface?.NetworkInterfaceId) {
      throw new Error('AWS 实例未绑定网卡，无法切换 IPv6')
    }

    const oldIpv6s = (networkInterface.Ipv6Addresses || [])
      .map((item) => item.Ipv6Address)
      .filter(Boolean)

    const assigned = await this.client.send(new AssignIpv6AddressesCommand({
      NetworkInterfaceId: networkInterface.NetworkInterfaceId,
      Ipv6AddressCount: 1
    }))
    const newIpv6 = assigned.AssignedIpv6Addresses?.[0]
    if (!newIpv6) {
      throw new Error('AWS 未返回新的 IPv6 地址')
    }

    if (oldIpv6s.length) {
      await this.client.send(new UnassignIpv6AddressesCommand({
        NetworkInterfaceId: networkInterface.NetworkInterfaceId,
        Ipv6Addresses: oldIpv6s
      }))
    }

    return {
      newIpv6,
      oldIpv6: oldIpv6s[0] || null,
      oldIpv6s
    }
  }

  async switchPublicIp(instanceId, options = {}) {
    const { switchIpv4, switchIpv6 } = this._resolveSwitchIpTypes(options)
    const rawInstance = await this._describeInstance(instanceId)
    const nic = this._getPrimaryNetworkInterface(rawInstance)
    if (!nic?.NetworkInterfaceId || nic.Attachment?.DeviceIndex !== 0 ||
        (options.vnicId && nic.NetworkInterfaceId !== options.vnicId) ||
        (options.expectedPublicIpv4 && rawInstance.PublicIpAddress !== options.expectedPublicIpv4)) {
      throw new Error('AWS 切换 IP 仅支持匹配的实例主网卡和主公网 IPv4')
    }
    const result = { switchedTypes: [], vnicId: nic.NetworkInterfaceId }

    if (switchIpv4) {
      Object.assign(result, await this._switchIpv4(instanceId, rawInstance))
      result.switchedTypes.push('ipv4')
    }

    if (switchIpv6) {
      Object.assign(result, await this._switchIpv6(rawInstance))
      result.switchedTypes.push('ipv6')
    }

    return {
      ...result,
      newIp: result.newIpv4 || result.newIpv6 || null,
      oldIp: result.oldIpv4 || result.oldIpv6 || null
    }
  }

  async listElasticIps() {
    const data = await this.client.send(new DescribeAddressesCommand({}))
    return data.Addresses.map(a => ({
      allocationId: a.AllocationId,
      publicIp: a.PublicIp,
      instanceId: a.InstanceId || null,
      associated: isAssociated(a)
    }))
  }

  async releaseUnusedElasticIps() {
    const data = await this.client.send(new DescribeAddressesCommand({}))
    const unassociated = data.Addresses.filter(a => a.AllocationId && !isAssociated(a))
    const results = []
    for (const ip of unassociated) {
      try {
        await this.client.send(new ReleaseAddressCommand({ AllocationId: ip.AllocationId }))
        results.push({ ip: ip.PublicIp, success: true })
      } catch (e) {
        results.push({ ip: ip.PublicIp, success: false, error: e.message })
      }
    }
    return results
  }

  async allowAllInboundTraffic(instanceId) {
    const data = await this.client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }))
    const ins = data.Reservations?.[0]?.Instances?.[0]
    if (!ins) throw new Error('实例不存在: ' + instanceId)
    const sgIds = ins.SecurityGroups?.map(sg => sg.GroupId) || []

    for (const groupId of sgIds) {
      try {
        await this.client.send(new AuthorizeSecurityGroupIngressCommand({
          GroupId: groupId,
          IpPermissions: [{ IpProtocol: '-1', IpRanges: [{ CidrIp: '0.0.0.0/0' }], Ipv6Ranges: [{ CidrIpv6: '::/0' }] }]
        }))
      } catch (err) {
        if (!err.message.includes('already exists') && err.name !== 'InvalidPermission.Duplicate') {
          throw err
        }
      }
    }
    return { success: true }
  }

  async _getCloudWatch() {
    if (this.cloudWatch) return this.cloudWatch
    if (this._cloudWatchPromise) return this._cloudWatchPromise

    this._cloudWatchPromise = loadAwsSdk().then((awsSdk) => {
      this.cloudWatch = new awsSdk.CloudWatch({
        region: this.region,
        credentials: this.cloudWatchCredentials
      })
      return this.cloudWatch
    })

    return this._cloudWatchPromise
  }

  async _getNetworkUsageMap(instanceIds = [], options = {}) {
    if (!instanceIds.length) return new Map()

    const cloudWatch = await this._getCloudWatch()
    const endTime = options.endTime ? new Date(options.endTime) : new Date()
    const startTime = options.startTime ? new Date(options.startTime) : new Date(endTime.getTime() - 24 * 60 * 60 * 1000)
    const period = Number(options.period || 3600)
    const chunkSize = 100
    const usageMap = new Map()

    for (let index = 0; index < instanceIds.length; index += chunkSize) {
      const chunk = instanceIds.slice(index, index + chunkSize)
      const metricDataQueries = []
      const queryMeta = new Map()

      chunk.forEach((instanceId, chunkIndex) => {
        const inId = `m${index + chunkIndex}in`
        const outId = `m${index + chunkIndex}out`

        queryMeta.set(inId, { instanceId, field: 'networkInBytes24h' })
        queryMeta.set(outId, { instanceId, field: 'networkOutBytes24h' })

        metricDataQueries.push(
          {
            Id: inId,
            MetricStat: {
              Metric: {
                Namespace: 'AWS/EC2',
                MetricName: 'NetworkIn',
                Dimensions: [{ Name: 'InstanceId', Value: instanceId }]
              },
              Period: period,
              Stat: 'Sum',
              Unit: 'Bytes'
            },
            ReturnData: true
          },
          {
            Id: outId,
            MetricStat: {
              Metric: {
                Namespace: 'AWS/EC2',
                MetricName: 'NetworkOut',
                Dimensions: [{ Name: 'InstanceId', Value: instanceId }]
              },
              Period: period,
              Stat: 'Sum',
              Unit: 'Bytes'
            },
            ReturnData: true
          }
        )
      })

      let nextToken = undefined
      do {
        const response = await cloudWatch.getMetricData({
          StartTime: startTime,
          EndTime: endTime,
          MetricDataQueries: metricDataQueries,
          ScanBy: 'TimestampAscending',
          NextToken: nextToken
        }).promise()

        for (const item of response.MetricDataResults || []) {
          const meta = queryMeta.get(item.Id)
          if (!meta) continue

          const total = (item.Values || []).reduce((sum, value) => sum + Number(value || 0), 0)
          const current = usageMap.get(meta.instanceId) || { networkInBytes24h: null, networkOutBytes24h: null }
          current[meta.field] = total
          usageMap.set(meta.instanceId, current)
        }

        nextToken = response.NextToken
      } while (nextToken)
    }

    return usageMap
  }

  async getNetworkUsage(instanceIds = [], options = {}) {
    const usageMap = await this._getNetworkUsageMap(instanceIds, {
      startTime: options.startTime,
      endTime: options.endTime,
      period: options.period || 3600
    })

    return new Map(Array.from(usageMap.entries()).map(([instanceId, usage]) => ([
      instanceId,
      {
        inBytes: usage.networkInBytes24h,
        outBytes: usage.networkOutBytes24h
      }
    ])))
  }

  async _attachNetworkUsage(instances = []) {
    const publicInstanceIds = instances
      .filter((instance) => Array.isArray(instance.publicIps) && instance.publicIps.length > 0)
      .map((instance) => instance.id)

    if (!publicInstanceIds.length) {
      return instances.map((instance) => ({
        ...instance,
        networkInBytes24h: null,
        networkOutBytes24h: null
      }))
    }

    let usageMap = new Map()
    try {
      usageMap = await this._getNetworkUsageMap(publicInstanceIds)
    } catch (_) {
    }

    return instances.map((instance) => {
      const usage = usageMap.get(instance.id) || {}
      return {
        ...instance,
        networkInBytes24h: Number.isFinite(Number(usage.networkInBytes24h)) ? Number(usage.networkInBytes24h) : null,
        networkOutBytes24h: Number.isFinite(Number(usage.networkOutBytes24h)) ? Number(usage.networkOutBytes24h) : null
      }
    })
  }

  static normalizeInstance(raw, region) {
    const publicIps = new Set()
    const privateIps = new Set()
    const ipv6Addresses = new Set()

    if (raw.PublicIpAddress) publicIps.add(raw.PublicIpAddress)
    if (raw.PrivateIpAddress) privateIps.add(raw.PrivateIpAddress)

    for (const item of raw.NetworkInterfaces || []) {
      const ips = interfaceIps(item)
      ips.publicIps.forEach(ip => publicIps.add(ip))
      ips.privateIps.forEach(ip => privateIps.add(ip))
      ips.ipv6Addresses.forEach(ip => ipv6Addresses.add(ip))
    }

    return {
      id: raw.InstanceId,
      displayName: raw.Tags?.find(t => t.Key === 'Name')?.Value || raw.InstanceId,
      state: raw.State?.Name?.toUpperCase() || 'UNKNOWN',
      publicIps: Array.from(publicIps),
      privateIps: Array.from(privateIps),
      ipv6Addresses: Array.from(ipv6Addresses),
      region,
      zone: raw.Placement?.AvailabilityZone || region,
      shape: raw.InstanceType,
      cpu: null,
      memoryGb: null,
      networkInBytes24h: null,
      networkOutBytes24h: null,
      provider: 'aws',
      timeCreated: raw.LaunchTime,
      tags: (raw.Tags || []).reduce((acc, t) => { acc[t.Key] = t.Value; return acc }, {}),
      raw
    }
  }
}
