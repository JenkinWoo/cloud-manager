# 云管理平台

一个用于统一管理 Oracle、AWS、Azure 和 DNS 资源的前后端项目。

## 功能概览

- 计算账户管理
- 云实例列表与操作
- 云流量看板
- 内嵌实例救援终端：Oracle / AWS / Azure 实例串口救援
- Oracle / AWS 实例创建
- DNS 记录管理
- 任务队列
- 系统日志筛选、按 ID 查询详情及复制日志
- Telegram 通知
- [远程 MCP 接入](docs/mcp-guide.md) 支持实例、网卡、IPv6、公网 IP、引导卷、流量、账单、任务和 DNS。默认只读，可单独创建允许操作资源的令牌。
- Docker 部署

## 技术栈

- 前端：Vue 3 + Vite
- 后端：Node.js + Express
- 数据存储：lowdb

## 项目结构

```text
backend/    后端服务与数据
frontend/   前端项目
```

## 系统日志详情

在“系统日志”页面点击“查看详情”，可查询该记录的完整错误信息、请求方法与路径、HTTP 状态码、耗时、来源地址、客户端及关联信息，并复制为 JSON。搜索框支持日志 ID 和来源地址。历史日志仅展示当时已保存的字段；已清理的记录会提示不存在。

登录后可调用 `GET /api/logs/:id` 查询单条日志；不存在时返回 HTTP 404。查询详情不会新增操作日志。

日志接口的隔离测试（Node.js 22，使用内存模拟数据，不读取或修改实际账户和日志）：

```bash
node --experimental-test-module-mocks --test tests/operationLog.test.mjs
```

## 实例救援终端

在左侧菜单打开 **实例救援终端**（`/cloud-shell`），或点击云实例卡片上的 **救援终端**。选择账户后自动加载实例，下拉框按实例名称选择，自动带入对应实例 ID；Azure 自动加载订阅，也可切换订阅选择实例。从实例卡片进入时会自动选中对应实例。点击连接后直接在本项目页面输入命令、查看输出，支持 Ctrl+C、Tab、终端缩放和断开连接。实例列表加载失败时请刷新重试。

**实例救援终端**通过云平台串口连接目标系统，不依赖实例公网 IP、SSH 服务或来宾网络。已实现 Oracle Console Connection、AWS EC2 Serial Console 和 Azure Serial Console 适配；操作系统仍可能要求用户名和密码。连接不会自动重启实例、启用账户级串口策略或修改防火墙。

部署、各平台权限、支持范围和故障排查见 [云终端使用说明](docs/cloud-terminal-guide.md)。所有会话沿用本项目登录认证。终端输入、输出及临时连接凭据不持久化。离开页面会清理本会话的连接；空闲 15 分钟或总时长达到 1 小时后自动断开。

隔离测试（不读取实际账户数据、不连接云平台）：

```bash
node --experimental-test-module-mocks --test tests/cloudShell.test.mjs tests/cloudTerminalProviders.test.mjs
```

## API Key 获取指南

添加云账号或 DNS 账号前，可以先参考以下文档获取对应平台的访问凭证：

- [Oracle API Key 获取教程](docs/oracle-api-key-guide.md)
- [AWS API Key 获取教程](docs/aws-api-key-guide.md)
- [Azure API Key 获取教程](docs/azure-api-key-guide.md)
- [Cloudflare DNS API Token 获取教程](docs/dns-cloudflare-guide.md)
- [Aliyun DNS AccessKey 获取教程](docs/dns-aliyun-guide.md)
- [Tencent Cloud DNSPod SecretId / SecretKey 获取教程](docs/dns-tencentcloud-guide.md)
- [Huawei Cloud DNS AK / SK 获取教程](docs/dns-huaweicloud-guide.md)

建议为本项目单独创建权限最小化的用户或 Token，不要使用主账号、Root 账号或全局 API Key；密钥只会在创建时完整显示一次，请妥善保存并避免提交到 Git。

## 本地开发

安装依赖：

```bash
npm install
cd frontend && npm install
```

启动后端：

```bash
npm run server
```

启动前端：

```bash
npm run frontend
```

同时启动前端和后端（后端支持热更新）：

```bash
npm run dev
```

## Docker 部署

项目已提供 Docker 部署文件，详细说明见：

`DEPLOY_DOCKER.md`

快速启动：

```bash
docker compose up -d
```

默认访问地址：

```text
http://localhost:3001
```

## 自动打包、Release 与更新

项目提供 GitHub Actions 工作流：推送到 `master` 时，只有 `package.json` 中的 `version` 相对上一次推送发生变化，才会自动构建 Docker 镜像并推送到 GitHub Container Registry：

```text
ghcr.io/jenkinwoo/cloud-manager
```

镜像标签包含：

- `latest`
- `package.json` 中的版本号，例如 `1.3.1`
- 当前提交 SHA

同时，`Release` 工作流也遵循同一条规则：只有当本次推送相对上一次推送修改了 `package.json` 中的 `version` 时，才会自动创建或更新对应的 GitHub Release，例如 `v1.3.3`。Release 页面会保存以下资源：

- `cloud-manager-版本号.tar.gz`
- `cloud-manager-版本号.zip`
- `SHA256SUMS.txt`

Release notes 会自动写入上一次 package 版本号变更到本次 package 版本号变更之间的提交日志、发布资源说明和 Docker 镜像标签。未修改 `version` 的普通提交会跳过 Release；每次发布新更新前，请先递增 `package.json` 与 `package-lock.json` 中的版本号。如果同一个版本号已经发布过，新工作流会失败并提示需要 bump version，避免多个更新共用同一份日志。

应用左侧菜单会显示当前版本号，并通过后端 `/api/version` 检查 GitHub 上 `package.json` 的最新版本。发现新版本后，版本弹窗会显示最新版本号、GitHub 发布页入口，以及“立即更新并重启”按钮。

Docker 部署时，`docker-compose.yml` 默认使用 GitHub Actions 构建好的镜像：

```text
ghcr.io/jenkinwoo/cloud-manager:latest
```

启动服务：

```bash
docker compose up -d
```

这样后续点击“立即更新并重启”时，不需要在服务器上重新 `docker compose up -d --build`。应用会调用 Watchtower HTTP API，Watchtower 拉取最新的 `latest` 镜像并重启 `cloud-manager` 容器。

自动更新流程：

1. 修改 `package.json` / `package-lock.json` 版本号并推送到 `master`。
2. GitHub Actions 构建并推送 `ghcr.io/jenkinwoo/cloud-manager:latest`。
3. GitHub Actions 创建 `v版本号` Release，上传资源包并生成更新日志。
4. 应用通过 `/api/version` 检查 GitHub 上的最新版本号。
5. 发现新版本后，左侧版本弹窗提示更新。
6. 点击“立即更新并重启”。
7. 后端调用 Watchtower，拉取最新镜像并重启容器。
8. 容器重启后运行新版本。
9. 前端约 30 秒后自动刷新页面。

如果你不是 Docker 部署，而是直接用 Node/PM2/systemd 运行源码，可以改用固定脚本模式：复制 `scripts/update-and-restart.example.sh` 为 `scripts/update-and-restart.sh`，修改最后的重启命令，并配置 `APP_UPDATE_SCRIPT="scripts/update-and-restart.sh"`。

## 环境变量

后端支持以下环境变量：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3001` | 后端服务监听端口。 |
| `CLOUD_READ_TIMEOUT_MS` | `8000` | 云资源读取接口的超时时间，单位毫秒。 |
| `OPERATION_LOG_MAX` | `1000` | 操作日志最多保留条数；系统设置中的日志保留天数会同时生效，默认保留最近 30 天。 |
| `APP_UPDATE_PACKAGE_URL` | `https://raw.githubusercontent.com/JenkinWoo/cloud-manager/master/package.json` | 版本检查使用的远程 `package.json` 地址。 |
| `APP_UPDATE_RELEASE_URL` | `https://github.com/JenkinWoo/cloud-manager/releases` | 版本弹窗的 GitHub 更新页面地址。 |
| `APP_UPDATE_WEBHOOK_URL` | 空 | Docker 自动更新触发地址；`docker-compose.yml` 中默认指向 Watchtower。 |
| `APP_UPDATE_WEBHOOK_TOKEN` | 空 | 调用自动更新 Webhook 时使用的 Bearer Token；Docker 部署中已由 `docker-compose.yml` 内部配置，通常不需要手动设置。 |
| `APP_UPDATE_SCRIPT` | 空 | 非 Docker 部署时使用的固定部署脚本路径。未配置 Webhook 或脚本时，前端只显示更新提示，不允许点击自动更新。 |

## 数据说明

运行过程中产生的数据默认保存在：

```text
backend/data
```

该目录已加入 `.gitignore`，不建议提交到 Git。

## Git 提交建议

建议不要提交以下内容：

- `node_modules`
- `frontend/dist`
- `backend/data`
- 本地 `.env` 文件
