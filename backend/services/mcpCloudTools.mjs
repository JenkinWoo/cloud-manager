import { z } from 'zod'
import { getComputeProvider } from '../providers/registry.mjs'
import { AZURE_COST_POLICY } from '../utils/azureCostPolicy.mjs'
import { syncTrafficUsage } from './trafficUsage.mjs'

// Use the same strict schemas, authorization, redaction and audit wrapper as the core tools.
export function registerCloudTools(register, { id, scope, instance, accountById, compute }) {
  const azure = { accountId: id, subscriptionId: id }
  const location = z.string().regex(/^[a-z0-9]{2,64}$/)
  const volume = { accountId: id, volumeId: id }
  const target = {
    vnicId: id.optional().describe('VNIC ID from list_instance_vnics.'),
    expectedPublicIpv4: z.ipv4().optional().describe('Current public IPv4 of the target interface. Checked together with vnicId when both are provided.')
  }
  const allowNetworkSetup = z.boolean().default(false).describe('Allow OCI to enable IPv6 on the shared VCN and subnet if missing.')
  const vnicTarget = args => ({ vnicId: args.vnicId, expectedPublicIpv4: args.expectedPublicIpv4, requireUnique: true })
  const capabilities = provider => provider.constructor.capabilities || []
  function requireCapability(args, ...required) {
    const provider = compute(args)
    for (const capability of required) {
      if (!capabilities(provider).includes(capability)) throw new Error(`当前账户不支持 ${capability}，请查询 get_capabilities`)
    }
    return provider
  }

  register('get_capabilities', 'Read provider capabilities and Azure cost policy. No subscription needed.',
    { accountId: id }, false, ({ accountId }) => {
      const account = accountById(accountId)
      return { provider: account.computeProvider, capabilities: capabilities(getComputeProvider(account)),
        ...(account.computeProvider === 'azure' ? { costPolicy: AZURE_COST_POLICY } : {}) }
    })
  register('get_traffic_usage', 'Read current month traffic totals and per-instance metrics, including previously seen deleted instances.',
    scope, false, args => syncTrafficUsage(accountById(args.accountId), compute(args), { subscriptionId: args.subscriptionId }))
  register('list_instance_vnics', 'List attached network interfaces and their IPs for one instance. Check the VNIC ID and IPv4 before changing IPs.',
    instance, false, args => requireCapability(args, 'list_instance_vnics').listInstanceVnics(args.instanceId))
  register('list_volumes', 'List Oracle boot volumes and their current size in GB.',
    { accountId: id }, false, args => requireCapability(args, 'list_boot_volumes').listBootVolumes())
  register('list_elastic_ips', 'List AWS Elastic IPs and their association status in the account region.',
    { accountId: id }, false, args => requireCapability(args, 'elastic_ip').listElasticIps())
  register('list_public_ips', 'List Azure public IP resources, associations and eligibility for binding.',
    azure, false, args => requireCapability(args, 'manage_public_ips').listPublicIps())
  register('azure_locations', 'List locations allowed for this Azure subscription.',
    azure, false, args => compute(args, true).listLocations(args.subscriptionId))
  register('azure_vm_sizes', 'Read eligible Azure VM sizes in a location.',
    { ...azure, location }, false, args => compute(args, true).listVmSizes(args.location, args.subscriptionId))
  register('azure_subscription_billing', 'Read the current billing and benefit information for one Azure subscription.',
    azure, false, args => compute(args, true).getSubscriptionBilling(args.subscriptionId))

  register('add_ipv6', 'Assign an IPv6 address to one Oracle VNIC. Specify vnicId or expectedPublicIpv4 on multi-interface instances. Reuses an existing IPv6 by default. Guest configuration and DNS are separate.',
    { accountId: id, instanceId: id, ...target, allowNetworkSetup, allowAdditional: z.boolean().default(false) }, true,
    args => requireCapability(args, 'ipv6').addIpv6(args.instanceId, {
      ...vnicTarget(args), allowNetworkSetup: args.allowNetworkSetup, allowAdditional: args.allowAdditional
    }))
  register('switch_public_ip', 'Replace selected IP families on one Oracle VNIC or the AWS primary interface. Removes old addresses, including all old IPv6s if selected. Can disconnect clients and incur charges. Update DNS separately.',
    { accountId: id, instanceId: id, ...target, ipTypes: z.array(z.enum(['ipv4', 'ipv6'])).min(1).max(2), allowNetworkSetup }, true, args => {
      const ipTypes = [...new Set(args.ipTypes)]
      const provider = requireCapability(args, ...ipTypes.map(type => type === 'ipv4' ? 'switch_ip' : 'switch_ipv6'))
      return provider.switchPublicIp(args.instanceId, { ipTypes, ...vnicTarget(args), allowNetworkSetup: args.allowNetworkSetup })
    }, true)
  register('create_public_ip', 'Create a chargeable Azure static public IPv4. Reuse the same requestId for retries.',
    { ...azure, location, requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/) }, true,
    args => requireCapability(args, 'manage_public_ips').createPublicIp({ location: args.location, requestId: args.requestId }))
  register('bind_public_ip', 'Bind an existing Azure public IP or create and bind a new chargeable IPv4.',
    { ...azure, instanceId: id, mode: z.enum(['existing', 'new']), publicIpId: id.optional() }, true, args => {
      if ((args.mode === 'existing') !== Boolean(args.publicIpId)) throw new Error('仅 existing 模式必须提供 publicIpId，new 模式请省略')
      return requireCapability(args, 'bind_public_ip').bindPublicIp(args.instanceId, { mode: args.mode, publicIpId: args.publicIpId })
    }, true)
  register('delete_public_ip', 'Permanently delete an Azure public IP. Optional detachment only applies to an unused NIC.',
    { ...azure, publicIpId: id, detachUnusedNic: z.boolean().default(false) }, true,
    args => requireCapability(args, 'manage_public_ips').deletePublicIp(args.publicIpId, { detachUnusedNic: args.detachUnusedNic }), true)
  register('release_unused_elastic_ips', 'Release ALL currently unassociated AWS Elastic IPs in the account region. Addresses may be lost permanently.',
    { accountId: id, confirm: z.literal(true) }, true, async args => {
      const results = await requireCapability(args, 'elastic_ip').releaseUnusedElasticIps()
      const released = results.filter(item => item.success).length
      return { released, results, ...(released < results.length ? { status: 'error', error: '部分弹性 IP 释放失败，请检查 results' } : {}) }
    }, true)
  register('rename_instance', 'Change the display name of an instance.',
    { ...instance, displayName: z.string().regex(/^[^\x00-\x1f\x7f]+$/).trim().min(1).max(255) }, true,
    args => requireCapability(args, 'rename_instance').renameInstance(args.instanceId, args.displayName))
  register('modify_instance_config', 'Change Oracle flexible shape CPU and RAM. May restart the instance or incur charges.',
    { accountId: id, instanceId: id, ocpus: z.number().positive(), memoryGb: z.number().positive() }, true,
    args => requireCapability(args, 'modify_config').modifyInstanceConfig(args.instanceId, { ocpus: args.ocpus, memoryGb: args.memoryGb }), true)
  register('resize_volume', 'Increase Oracle boot volume size in GB. This cannot be reversed and may incur charges.',
    { ...volume, sizeInGBs: z.number().int().positive() }, true,
    args => requireCapability(args, 'resize_boot_volume').resizeBootVolume(args.volumeId, args.sizeInGBs), true)
  register('delete_volume', 'Detach and permanently delete an Oracle boot volume. This can cause data loss.',
    { ...volume, confirm: z.literal(true) }, true,
    args => requireCapability(args, 'delete_boot_volume').deleteBootVolume(args.volumeId), true)
  register('setup_network', 'Create a new Oracle VCN, internet gateway and subnet with unrestricted security rules. Repeating creates another network.',
    { accountId: id, confirm: z.literal(true) }, true, args => requireCapability(args, 'create_network').createNetwork(), true)
  register('allow_all_inbound_traffic', 'Open all inbound traffic to the internet. Shared rules can affect other instances. Oracle also opens outbound traffic and supports VNIC selectors.',
    { ...instance, ...target, confirm: z.literal(true) }, true, args => {
      const provider = requireCapability(args, 'allow_all_inbound_traffic')
      if (accountById(args.accountId).computeProvider === 'oracle') {
        return provider.allowAllInboundTraffic(args.instanceId, vnicTarget(args))
      }
      if (args.vnicId || args.expectedPublicIpv4) throw new Error('仅 Oracle 防火墙操作支持指定网卡')
      return provider.allowAllInboundTraffic(args.instanceId)
    }, true)
}
