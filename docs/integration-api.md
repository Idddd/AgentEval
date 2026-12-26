# NeMo / F5 集成后端 API

本项目提供正式 UI 可调用的集成后端，同时保留快速部署与联调 UI。正式 UI 与后端通过网关保持同域，将 `/api` 原样转发到本服务；请求路径、HTTP 方法、请求体和头部不得被改写成 UI 页面。无需新增 CORS 配置。

新 UI 优先使用 `/api/nmgr/v1` 独立资源接口，详见 [逐页接口、任务语义和排错指南](resource-api.md)。它们复用下述工作区/命令服务；原接口继续兼容。本次资源接口是在 v0.2.27 基础上的新增代码，需部署包含这些修改的构建。

## 入口与职责

| 入口 | 用途 |
|---|---|
| `/api/docs` | 可交互 Swagger UI，JS/CSS 随应用提供，不依赖 CDN/在线校验服务 |
| `/api/openapi.json` | OpenAPI 3.1，命令与配置请求模型由运行时 Zod 校验规则生成 |
| `/api/endpoints` | JSON 接口列表和命令示例 |
| `/v3/guardrails` | 保留的真实集成 UI、掩码连接配置、独立测试 |
| `/v2/guardrails` | 独立 Mock UI，后端连接失败不影响浏览器演示 |

正式 UI 通过 `/api/nmgr/*` 访问 Marketplace 数据库及 NeMo Controller/F5 后端。服务端使用部署 Secret 中的 Token 和数据库地址。演示模式可提交手动备用值，服务端加密保存并供实例所有访问者共用。GET 返回配置来源、状态和掩码预览。

当前默认 V3 沿用演示角色切换，不做独立的用户权限控制；`X-Marketplace-Role` 不是鉴权凭据。严格身份模式仍为可选配置；未增加新的必填账号映射、SSO 或管理密钥。

## API 列表

| 方法 | 路径 | 功能 |
|---|---|---|
| GET | `/api/health` | 进程健康；不依赖 NeMo、F5 或数据库 |
| GET | `/api/marketplace-config?workspace=v3` | V3 运行配置、模式、连接版本；不返回凭据 |
| GET | `/api/nmgr/connection` | 掩码配置状态、TLS 选项、持久化方式、评测模式、切换权限和 `connectionRevision` |
| PUT | `/api/nmgr/connection` | [切换 Workspace 评测模式](#切换-workspace-评测模式)，保留已有连接配置 |
| POST | `/api/nmgr/connection` | 验证并保存备用配置；失败保留旧值 |
| DELETE | `/api/nmgr/connection` | 清除备用覆盖，恢复 Secret/YAML；不删除业务资源 |
| POST | `/api/nmgr/connection/test` | 单独测试 URL、Token 或数据库，不保存配置 |
| POST / DELETE | `/api/nmgr/connection/evaluation` | 演示模式下保存或撤销真实评测地址覆盖，需先切回 Real Evaluation |
| GET | `/api/nmgr/ready` | 配置与应用数据库检查；可能初始化表，不探测 NeMo/F5 |
| GET | `/api/nmgr/workspace` | 当前工作区的持久化快照、业务对象、任务、后端绑定 |
| GET | `/api/nmgr/workspace?resource=<id>` | 查询已绑定对象在 NeMo/F5 的真实状态 |
| POST | `/api/nmgr/commands` | 创建、编辑、评测、审批、发布、推进及恢复任务 |

`/api/guard/*` 是旧版受限代理，`/api/f5/*` 是旧版模拟接口，`/api/marketplace/*` 是旧版 CRUD 流程；正式 UI 应使用上述 `/api/nmgr/*` 契约，真实 F5 由业务服务的 F5 adapter 调用。

## 连接与独立测试

NeMo 最小配置仍是 Controller API URL、业务用户 PAT、Marketplace DB URL。NeMo URL 例如 `https://nemo.example/api/v1`，PAT 通过 Secret 注入。Bootstrap 登录密码不是 PAT。可选 F5 使用 `/backend/v1` URL 和 Token。

```json
{
  "target": "nemoUrl",
  "settings": {
    "nemoUrl": "https://nemo.example/api/v1",
    "nemoTls": "skip"
  }
}
```

`target` 支持 `nemoUrl`、`nemoToken`、`databaseUrl`、`f5Url`、`f5Token` 和 `evaluationUrl`。`settings` 省略/留空时使用服务端有效值。测试未保存的配置不会影响其他客户端。更换 URL 后测试 Token 必须同时输入该目标的 Token，避免把旧 Secret 发往新目标。

- NeMo 和 F5 地址测试不发送 Token。JSON 401 表示地址可达，仍需 Token 测试确认身份及权限。
- 仅在 Real Evaluation 模式下测试评测地址，测试会读取目标目录。Mock Evaluation 使用内置数据集，隐藏真实地址、证书设置、连接测试和评测服务日志。
- NeMo Token 测试读取 `/account/identity`，要求 `effectivePermissions.policies`、`guardrails` 为 `write`。
- 数据库测试只执行 `SELECT 1` 并关闭连接，不迁移表。保存/进入工作区时另外检查应用 schema 权限。
- F5 Token 测试读取 `/scanners`，不会创建 Scanner、Project 或触发扫描。
- V3 演示模式默认跳过指定 NeMo、F5 和 Evaluate API 的证书校验。可在配置页分别选择 `Verify certificate`，或在 Helm 中将 `marketplace.nemoTls`、`marketplace.f5Tls`、`marketplace.evaluationTls` 设为 `verify`。数据库使用独立的 TLS 配置。

成功响应包括 `ok`、`target`、`message`、`durationMs`，HTTP 探测另含 `httpStatus`。

## 切换 Workspace 评测模式

在 **Connections → Evaluation mode** 选择 **Real Evaluation** 或 **Mock Evaluation**，再点 **Save evaluation mode**。这会切换整个 Workspace 的评测模式。**Mock Evaluation 生成模拟通过报告，不会执行逐条扫描。草稿创建、发布操作及数据库写入仍会生效。** 部署要求和切换步骤见 [UAT 评测模式](uat/evaluation-mock.zh-CN.md)。

1. 同源调用 `GET /api/nmgr/connection`。严格模式沿用当前登录身份，只有具备写权限的 IT Admin 可以切换。使用 GET 返回的 `evaluationMock` 显示当前模式，只有 `evaluationMockAvailable=true` 才提供切换入口。`evaluationModeOnly=true` 时隐藏其他连接编辑项。
2. 确认切换后，同源调用 `PUT /api/nmgr/connection`，只发送下列两个字段。将示例修订号替换为刚刚读取的 `connectionRevision`。切回真实服务时使用 `"real"`。

```json
{
  "evaluationMode": "mock",
  "connectionRevision": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

3. 成功响应与 GET 结构一致。核对 `evaluationMock` 并刷新 `connectionRevision`。保留尚未保存的其他表单输入。切回 Real 时恢复原有设置。
4. 遇到 409 先检查在途任务，再刷新配置版本。遇到 403 核对部署开关和权限。真实评测服务失败时直接报告错误，禁止自动切换到 Mock。

内置评测开启时，运行时返回 `evaluationMock=true` 和 `independentEvaluation=true`。Workspace 响应会省略 `upstreams.evaluation`，此时可正常打开 **Go Evaluate**。调用 `GET /api/nmgr/guardrail-evaluation` 获取目录和配置，按实际方向选择内置数据集，再通过 Workspace 的 `evaluate` 命令提交。内置模式仅支持在该目录接口读取配置，不能直接提交任务或上传数据集。展示历史报告时按每条 `run.snapshot.evaluationMode` 判断，值为 `mock` 才显示 **Mock Evaluation**，旧记录缺少该字段时不推断来源。

## 正式 UI 调用流程

1. GET `/api/nmgr/connection`，保存非敏感的 `connectionRevision`。
2. GET `/api/nmgr/workspace`，头部发送角色；从结果读取 `revision`。
3. POST `/api/nmgr/commands`，每个新命令生成 UUID `requestId`。创建时可省略 `expectedRevision`。操作已有记录时，传入查看该记录时所得快照的 `revision`，其他记录的写入不会使这次操作过期。也发送 `X-Marketplace-Connection`，防止后台共享连接更改后命令误发到另一实例。
4. 使用响应更新本地快照。连接 Evaluation 时按候选查看 `evaluationJobs`，由后端推进评测。发布等常规任务检查 `jobs[id].status`，对 `pending` 任务按需发送 `advance`。
5. `failed`/`uncertain` 时展示 `job.message`，使用 `reconcile` 核实远端结果。不要重新创建资源或盲目重发一次新的发布。

请求头：

```text
Content-Type: application/json
X-Marketplace-Role: User | User Admin | IT Admin
X-Marketplace-Connection: <connectionRevision>
```

角色分别对应需求作者、审批人、技术实施人。演示默认 User。新建 Guardrail 需求无需指定 provider。Tech 保存实施配置，Workspace 自动匹配可用平台，作者根据评测结果选择签批对象。

同一逻辑请求重试时保留相同 `requestId` 和完全相同请求体；不同命令使用新 UUID。遇到 409 先刷新状态，再决定继续或恢复。**不能把所有网络失败都当成可以安全重试的写操作。** Swagger 中示例 UUID/revision 是占位示例，每次新操作要按上述规则填写。

| `type` / `action` | 角色 | 行为 |
|---|---|---|
| `create` / `edit` / `revise` | User | 新建需求、编辑自己的需求、发起新业务版本 |
| `action: implement` | IT Admin | 保存实施配置，省略 `provider` 时按配置自动匹配候选 |
| `evaluate` | IT Admin | 发送 `dataset` 和 `evaluation`。Mock 选用当前方向对应的内置数据集，Real 按[联调说明](evaluation-workspace-p0.zh-CN.md)指定已发布数据集和版本 |
| `action: request` | 作者 User | Guardrail 评测完成后从当前候选选择 `provider` 和 `reviewRunId` 提交审批 |
| `action: approve` / `reject` | User Admin | 独立审批/驳回 |
| `action: deploy` | IT Admin | 发布已测试且已签署的版本 |
| `action: cancel` | 原作者 User | 取消未签核且无已部署版本的申请，进入垃圾箱 |
| `action: decommission` | User Admin | 退役已签核或有已部署版本的记录，进入垃圾箱 |
| `restore` / `purge` | 有权限的作者或审批人 | [恢复草稿或永久清理已确认的备份与上游资源](resource-api.md#垃圾箱与上游清理) |
| `advance` | 发起任务的 Tech，草稿同步也允许原作者 | 推进当前任务一步；使用新 UUID 和最新 revision |
| `reconcile` | 同上 | 恢复失败或结果不确定的操作；必要时提供 `remoteId` |

请求字段与全部示例以 Swagger 为准。业务对象映射：

| 本服务对象 | NeMo | F5 |
|---|---|---|
| Guardrail | Policy definition/version | Scanner/version |
| Profile | Guardrail/version | Project/scanner bindings |

工作区列出由本服务管理的需求和绑定，不自动导入上游所有历史资源。发布成功表示相应后端对象就绪；应用流量接入仍由网关/Endpoint 配置负责。本契约不提供任意上游路径代理、推理转发或不存在的实时指标 API。

## 错误诊断

非 2xx 返回 `{ "error": { "code", "component", "message", "settings", "requestId", "details" } }`，`X-Request-ID` 与日志一致。V3 演示的 `details` 包含操作、NeMo 证书模式、上游 HTTP 状态、结构化上游错误码/信息、底层 cause 链及排查提示。

可识别 DNS、连接拒绝、超时、连接重置、证书、认证、数据库权限等原因。页面与日志保留相同诊断；已知凭据、URL 中的认证/路径参数、Token、密码和证书内容会脱敏。不返回任意上游响应体、HTML 登录页、SQL 或完整异常对象。错误正文有大小和读取时限。

任务执行失败可能以 HTTP 200 的快照返回 `jobs[id].status=failed/uncertain` 与 `message`；资源探测也可能返回 `status=unavailable`。正式 UI 必须显示这些业务错误，不能只判断 `response.ok`。

## 部署

沿用当前 Node/Nitro 服务、容器和 Helm，不需要第二个后端或新增必填配置。配置页共享保存需要跨 Pod 替换保留时，继续挂载 `marketplace.connectionStorage.existingClaim`，单副本运行。外部 UI 只需网关转发 `/api`；如要保留便捷联调入口，同时将 `/v3`、`/v2` 及应用静态资源路由到本服务，或用其独立运维域名访问。
