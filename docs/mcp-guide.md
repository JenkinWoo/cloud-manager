# 远程 MCP 接入

Cloud Manager 提供 `/mcp` 接口，使用官方 MCP SDK 的 **Streamable HTTP** 无会话模式。只读令牌可以使用 18 个查询工具。操作令牌共可使用 36 个工具，覆盖实例、网络、引导卷、任务和 DNS。

**升级提示**　更新后端并重启服务，再让客户端重新连接或刷新 `tools/list`。已有操作令牌会获得新增的写入能力，包括修改共享网络和删除引导卷。请检查令牌用途，及时撤销不再使用的令牌。只读令牌仍然只能查询。

## 开始使用

1. 登录管理页面，打开 **系统设置 → 远程 MCP · AI 接入**。
2. 勾选“启用远程 MCP”，保存设置。新安装默认关闭。
3. 输入令牌用途名称，默认选择“只读”，生成令牌。有效期默认 90 天，可选 1–365 天。
4. 保存一次性显示的令牌，点击“复制客户端配置”，填写到 AI 客户端中。

连接地址为 `https://你的域名/mcp`，请求头为 `Authorization: Bearer <令牌>`。以下适用于支持 `url` 和 `headers` 配置的客户端；其他客户端请在界面中填写对应字段：

```json
{
  "mcpServers": {
    "cloud-manager": {
      "url": "https://cloud.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

客户端必须支持 Streamable HTTP 和自定义 Bearer 请求头。此接口不提供 OAuth 授权流程，也不提供旧式 `/sse` 传输；仅支持 OAuth 的客户端不能直接使用此配置。

令牌覆盖**所有已启用的计算和 DNS 账户**，目前没有逐账户授权。只读令牌不能创建其他令牌、登录管理后台或调用修改工具。服务端只保存令牌的 SHA-256 摘要；遗失后需重新生成。最多保留 20 个有效令牌。

在同一设置页撤销令牌或关闭 MCP 后，后续请求会立即拒绝。已提交的云操作不会因此回滚，也不会自动取消任务。

## 工具

| 权限 | 工具 | 用途 |
| --- | --- | --- |
| 只读 | `list_accounts` | 启用的计算和 DNS 账户，不含凭证 |
| 只读 | `get_capabilities` | 用 `accountId` 查询平台能力，Azure 还返回费用策略 |
| 只读 | `list_instances` / `get_instance` | 实例列表与详情，不含 SDK 原始数据 |
| 只读 | `list_instance_vnics` | Oracle、AWS、Azure 实例的网卡 ID、子网、主网卡标志和地址 |
| 只读 | `get_traffic_usage` | 按服务器本地月份统计当前账户流量，Azure 按订阅区分。含已记录的删除实例和指标缺失提示 |
| 只读 | `list_volumes` | Oracle 引导卷、容量和状态 |
| 只读 | `list_elastic_ips` | AWS 当前区域弹性 IP 与关联状态 |
| 只读 | `list_public_ips` | Azure 公网 IP、关联状态和绑定条件 |
| 只读 | `azure_subscriptions` | Azure 可用订阅 |
| 只读 | `azure_locations` / `azure_vm_sizes` | Azure 允许的区域和指定 `location` 下的可用机型 |
| 只读 | `azure_subscription_billing` | 指定订阅的当月账单与权益数据 |
| 只读 | `azure_create_options` | 免费配置候选、配额及校验结果 |
| 只读 | `get_billing` | 账户账单，默认当前 UTC 月份，可按月或起止日期查询；结束日期不包含在区间内 |
| 只读 | `list_tasks` / `get_task` | 任务状态、结果和错误，不含创建密码 |
| 只读 | `list_dns_records` | DNS 记录 |
| 允许操作 | `create_instance` | 按现有校验规则创建任务，返回 `taskId` |
| 允许操作 | `instance_action` | `START` / `STOP` / `REBOOT` / `HARD_REBOOT` |
| 允许操作 | `rename_instance` | 修改实例的 `displayName` |
| 允许操作 | `modify_instance_config` | 调整 Oracle 弹性规格的 `ocpus` 和 `memoryGb`，可能重启或增加费用 |
| 允许操作 | `add_ipv6` | 为 Oracle 网卡分配 IPv6，默认复用已有地址 |
| 允许操作 | `switch_public_ip` | Oracle 指定网卡或 AWS 主网卡切换 IP，指定 `ipTypes` 数组，可选 `ipv4`、`ipv6` 或两者 |
| 允许操作 | `create_public_ip` | 新建收费 Azure 静态 IPv4，需要 `location` 和 16–80 位字母、数字、下划线或短横线组成的 `requestId`。重试时复用请求标识 |
| 允许操作 | `bind_public_ip` | Azure 绑定公网 IP，`mode: "existing"` 需传 `publicIpId`，`mode: "new"` 新建收费 IP |
| 允许操作 | `delete_public_ip` | 删除 Azure 公网 IP，显式设置 `detachUnusedNic: true` 时允许先从未使用的网卡解绑 |
| 允许操作 | `release_unused_elastic_ips` | 批量释放 AWS 当前账户所在区域的全部未关联弹性 IP，需 `confirm: true` |
| 允许操作 | `resize_volume` | 扩大 Oracle 引导卷，需 `volumeId` 和大于当前容量的整数 `sizeInGBs`，可能产生费用 |
| 允许操作 | `delete_volume` | 分离并永久删除 Oracle 引导卷，需 `volumeId` 和 `confirm: true` |
| 允许操作 | `setup_network` | 创建 Oracle VCN、互联网网关和子网，使用全放通规则。每次调用都会新建，需 `confirm: true` |
| 允许操作 | `allow_all_inbound_traffic` | 放通所有入站流量，Oracle 同时放通出站流量。可能影响共享安全规则的其他实例，需 `confirm: true` |
| 允许操作 | `delete_instance` | 删除实例，按云平台规则处理关联资源 |
| 允许操作 | `upsert_dns_record` / `delete_dns_record` | 新增、更新、删除 DNS 记录 |
| 允许操作 | `cancel_task` | 取消待执行或运行中的任务；已提交的云请求可能继续完成 |

操作令牌包含全部只读工具。只读令牌的 `tools/list` 不会列出修改工具。工具清单由令牌权限决定，实际操作受账户平台能力及云端授权限制。调用前用 `get_capabilities` 核对。各工具的参数由 `tools/list` 的 JSON Schema 提供，不支持任意 HTTP 转发、任意方法调用、服务器命令执行或读取创建凭证。

## 按公网 IPv4 为 Oracle 网卡分配 IPv6

1. 用 `list_accounts` 取得 Oracle 的 `accountId`，用 `list_instances` 核对实例的 `publicIps` 和实例 ID。
2. 将 `accountId`、`instanceId` 传给 `list_instance_vnics`，查找 `publicIps` 包含目标 IPv4 的网卡。Oracle 返回每张 VNIC 的主私网 IPv4 及其关联公网 IPv4。
3. 使用操作令牌调用 `add_ipv6`，将示例中的 ID 和 IPv4 替换为查询结果。

```json
{
  "accountId": "oracle-account-id",
  "instanceId": "ocid1.instance.example",
  "vnicId": "ocid1.vnic.example",
  "expectedPublicIpv4": "192.0.2.42"
}
```

服务端重新查询该实例已挂载的网卡。只有一张时可省略两个选择条件，多张时必须用 `vnicId` 或 `expectedPublicIpv4` 唯一定位。两个条件同时提供时必须同时匹配。无匹配或有歧义时停止操作。Oracle 的切换 IP 和防火墙工具使用相同规则。

返回的 `ipAddress` 是目标 IPv6，`vnicId` 是实际网卡。已有 IPv6 时返回 `created: false`，明确需要再分配一个地址才传 `allowAdditional: true`。子网未启用 IPv6 时默认停止。允许修改共享 VCN 和子网时，给 `add_ipv6` 或 `switch_public_ip` 传 `allowNetworkSetup: true`，服务会按需申请 Oracle /56 前缀并选取空闲 /64。分配地址不会配置操作系统、路由、防火墙或 DNS。再次查询网卡确认分配结果，按需通过 `upsert_dns_record` 更新 AAAA。

切换 IP 可能中断连接。切换 IPv6 会移除目标网卡上原有的 IPv6 地址。AWS 仅支持切换主网卡地址，提供选择条件时会校验主网卡及其主公网 IPv4。双栈切换和网络初始化涉及多次云请求，失败或超时后请先重新查询资源状态，避免重复改动。

## Azure 与实例创建

Azure 实例查询和操作需提供 `subscriptionId`；可先调用 `azure_subscriptions`。创建 Azure 实例需要 `adminPassword`，先通过 `azure_create_options` 查询合适配置；留空区域和规格时由后端选择。创建继续使用网页的免费实例/硬盘校验和任务队列，默认不创建公网 IPv4。`createPublicIp: true` 表示创建收费 IPv4。配额中的 CPU 核数不是剩余免费小时，账单中的免费用量记录也不是未来免费权益保证。

Oracle 创建需要 `rootPassword`；AWS 可提供 `rootPassword` 或由后端生成。Oracle/AWS 沿用现有平台默认配置，不能承诺免费。创建凭证仍通过管理页面查看，不通过 MCP 返回。创建返回 `taskId` 后，使用 `get_task` 跟踪状态；遇到网络超时先检查任务，重复调用创建可能生成多个任务。

每次工具执行都记录 MCP 令牌名称、ID、工具名称、目标和执行结果到系统日志，不记录完整参数、令牌或密码。敏感字段及已知凭证在返回结果和错误中进行过滤。

## 部署与浏览器来源

`/mcp` 与现有网页/API 共用后端端口（默认 3001），无需增加 Docker 端口。外网接入应通过 HTTPS 反向代理；确保代理转发 `/mcp` 和 `Authorization` 请求头，并为较慢的云请求设置足够的超时时间。例如现有 Nginx 站点可增加：

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 300s;
    proxy_buffering off;
}
```

桌面或服务端客户端通常不带 `Origin`，持有效令牌即可访问。带 `Origin` 的浏览器客户端必须在设置页的“浏览器客户端来源”中登记精确来源，如 `https://ai.example.com`；不支持通配符或路径。浏览器来源许可不能代替令牌。开发模式的 Vite 已将 `/mcp` 转发到后端。

接口支持 `POST`，无独立 SSE 流或会话 ID；`GET` / `DELETE` 返回 405，`OPTIONS` 用于预检。服务关闭或令牌无效返回 401，来源不允许返回 403；每令牌每分钟最多 120 个 POST 请求、同时最多 8 个请求，超限返回 429 和 `Retry-After`。JSON 请求体上限为 128 KiB。

## 验证连接

可用以下初始化请求验证地址和令牌，将示例令牌替换为新生成的令牌：

```bash
curl https://cloud.example.com/mcp \
  -H 'Authorization: Bearer <YOUR_MCP_TOKEN>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"manual-check","version":"1.0"}}}'
```

隔离测试使用官方 MCP 客户端和内存模拟账户，不连接真实云平台或修改本地数据库：

```bash
node --experimental-test-module-mocks --test tests/mcp.test.mjs
```
