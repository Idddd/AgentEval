# NMGR 独立资源 API 接入与排错

状态：在 v0.2.27 基础上新增，需部署包含本次修改的后端。原 v0.2.27 镜像尚不包含这些新路径。

## 地址、身份和兼容

前缀是 `/api/nmgr/v1`。项目另一套 TaskLattice control-plane 使用 `/api/v1`，因此本集成服务采用独立命名空间。
新 UI 通过同域网关转发 `/api`，沿用已有登录身份。严格模式使用业务用户 Bearer 身份和服务端角色映射；默认演示模式的 `X-Marketplace-Role: User | User Admin | IT Admin` 仅用于切换工作台，不是安全边界。NeMo/F5 服务 Token 不交给前端。

`GET /api/nmgr/connection` 返回 `connectionRevision`，后续请求可通过 `X-Marketplace-Connection` 携带它，后端连接变化后旧请求返回 409。原 `/api/nmgr/workspace`、`/commands`、配置和探测接口全部保留，内置 V3 继续作为兼容客户端。新接口与旧接口共用身份、数据库、权限、工作流、幂等和 NeMo/F5 adapter。

切换评测服务使用同源 `PUT /api/nmgr/connection`，将 `evaluationMode` 和 `connectionRevision` 放入 JSON 请求体。切换影响整个 Workspace，数据库和 NeMo、F5 保留当前连接。权限、返回字段和异常处理见[评测模式切换指南](integration-api.md#切换-workspace-评测模式)。

## 其他前端直接调用 Marketplace API

浏览器跨源调用只支持严格 V3 的 `/api/nmgr/v1/*`。在部署的 Helm values 中配置 Marketplace 自身地址和允许调用 API 的前端来源，例如：

```yaml
marketplace:
  dataMode: live
  demoRoles: false
  publicOrigin: ""
  guardApiUrl: ""
  accountsConfigMap: "marketplace-accounts"
  allowedBrowserOrigins: []
```

在仓库外的部署配置中填入实际地址，保留已有数据库和 NeMo 凭据配置。直接配置环境变量或使用 Docker Compose 时，`MARKETPLACE_ALLOWED_BROWSER_ORIGINS` 的值为 JSON 数组。前端来源包含协议、主机和非默认端口。

Tech 可从 Marketplace 自身域名打开 `/v3/guardrails#connection`，进入 **Advanced settings → Allowed browser origins**。`evaluationModeOnly=true` 时页面只提供评测模式设置，此时可由同源管理端调用 `/api/nmgr/connection/allowed-origins`。用已映射的 Tech 用户 Token 读取当前配置，逐行编辑并保存。保存列表会替换部署列表，保存空列表会关闭跨源访问。**Restore deployment origins** 重新启用部署列表。保存值按工作区存入 Marketplace 数据库，不需要修改 Helm 或重启服务。

外部前端使用用户 Bearer Token 调用资源 API。网关转发 `OPTIONS`、`Origin` 和 `Authorization`，并保留 Marketplace 的 CORS 响应头。使用 Marketplace 同源网关转发 `/api` 时可保留空白名单。

严格 V3 的白名单支持导出或导入 JSON，导入使用当前 Tech 用户 Token 校验并替换名单。文件只包含来源列表。

V3 Demo 的 **Connection backup** 可导出已保存的手动连接设置，再选择该 JSON 验证和恢复。文件包含加密的手动凭据和设置，部署 Secret 继续从部署读取。恢复需要保留同一部署的 `connection.key`。例如 Pod 替换后仍需导入时，使用持久化连接存储。连接校验失败时保留原设置。

## 按页面接入

在 Swagger 的请求或响应中展开 **Schema**，可查看字段用途及 **UI usage**。前端 AI 可读取 `/api/openapi.json`，用 `x-page-coverage` 找到页面对应的操作，再读取字段、参数和响应头上的 `x-ui-usage`。按 schema 的枚举、必填和可空规则生成请求和渲染逻辑。

前端初始化时调用 `GET /api/nmgr/v1/me`（Swagger 操作 `getCurrentMarketplaceActor`）。响应包含 `actor.id`、`actor.name`、`actor.role`、`actor.unit` 和 `accessMode`。严格 V3 由 NeMo 验证用户 Token，再通过服务端账号映射确定角色和控制单元。前端用 `actor.role === "User Admin"` 显示 Control Unit Approver 工作台。待审批记录由 `GET /api/nmgr/v1/approval-requests?kind=Guardrail` 或 `?kind=Profile` 查询。审批接口会继续校验角色、控制单元、流程状态及审批人与申请人是否独立。

F5 真实目录导入新增 `POST /api/nmgr/v1/integrations/f5/imports`（请求体 `{}`），与 NeMo 导入独立；随后用 `GET /guardrails?provider=F5`、`GET /profiles?provider=F5` 获取列表。版本及精确绑定见 `item.imported.f5`。详情与故障隔离说明见 [F5 真实资源导入](f5-catalog-import.md)。

下表路径省略 `/api/nmgr/v1`。所有 ID 均为 Marketplace 本地 ID，只有 `/evaluations/{id}` 使用评测 run ID。

| 页面 / 操作 | 方法与路径 | 关键返回 / 注意事项 |
|---|---|---|
| Configurate Guardrails / Tech Requests | `GET /guardrails` | `items`、`pagination`、当前页的 `jobs/bindings` |
| Guardrail 详情 | `GET /guardrails/{id}` | `item`、`job`、`binding`。Used by Profiles 读取顶层 `usedByProfiles[]`，含 Profile 的 `id`、`name`、`draftReference`、`deployedReference` |
| All versions | `GET /guardrails/{id}/versions` 或 `GET /profiles/{id}/versions` | 从 `items[]` 读取业务版本号 `version`、当前标志 `isCurrent` 和部署标志 `isDeployed`；按版本降序。远端原生版本请从详情的 `item.imported` 或 `binding` 读取 |
| Configure Profiles | `GET /profiles` | 真实 Profile 列表；NeMo Guardrail 映射成这里的 Profile |
| Profile 详情 | `GET /profiles/{id}` | `item.refs`、`relatedGuardrails`、`binding` |
| 主动查询后端状态 | `GET /guardrails/{id}/backend-status`、`GET /profiles/{id}/backend-status` | 实时查询 NeMo/F5；200 也可能是 `status=unavailable`，不得显示连接正常 |
| 新建 | `POST /guardrails`、`POST /profiles` | `draft` 不传 kind；新建 Guardrail 需求等待 Tech 配置源 |
| 编辑草稿 | `PUT /guardrails/{id}`、`PUT /profiles/{id}` | 提交完整可编辑 draft，不是任意字段 PATCH；id/kind 由路径确定 |
| 创建新业务版本 | `POST /guardrails/{id}/revisions`、`POST /profiles/{id}/revisions` | 保留既有发布版本，复用原工作流 |
| Tech 保存实施配置 | `POST /guardrails/{id}/implementation` | 提交 `config`，省略 `provider` 时自动匹配支持的平台，已部署的 Guardrail 保持原平台 |
| 评测候选列表 | `GET /evaluation-candidates` | TEST READY / TEST PASSED / TEST FAILED 的 Guardrail |
| 发起评测 | `POST /guardrails/{id}/evaluations`、`POST /profiles/{id}/evaluations` | 连接评测服务时传 `dataset` 和 `evaluation`，其中包含 `target`、`revision`、`dataset_id`、`dataset_version`。省略 `cases`，轮询返回的 `jobUrl` 并刷新资源查看其他候选 |
| 评测历史 / 详情 | `GET /evaluations`、`GET /evaluations/{id}` | 真实保存的 runs/evidence；没有运行过则为空 |
| 提交审批 | `POST /guardrails/{id}/approval-requests`、`POST /profiles/{id}/approval-requests` | 原作者提交。Guardrail 从 `providerCandidates` 选择 `provider` 和 `reviewRunId`。Profile 需要与当前修订及成员版本匹配的完整报告。V3 评测用例不匹配可送人工评审，执行错误、缺失或过期报告不可提交 |
| Sign-Off 列表 | `GET /approval-requests?kind=Profile` 或 `kind=Guardrail` | 当前待审批资源；默认只返回 SIGNOFF REQUESTED |
| 审批上下文 | `GET /approval-requests/{id}` | 当前资源版本和业务状态，不是历史审批单快照 |
| 批准 / 拒绝 | `POST /approval-requests/{id}/approve`、`/reject` | 拒绝须填 reason；原有独立审批人校验不变 |
| Deployment 列表 | `GET /deployments?kind=Profile` 或 `kind=Guardrail` | 当前 SIGNED OFF 和曾经发布的资源；结合 jobs 判断发布中/失败 |
| 发布上下文 | `GET /deployments/{id}` | 当前实体、job、binding；不是不可变的部署历史记录 |
| 发起发布 | `POST /guardrails/{id}/deployments`、`POST /profiles/{id}/deployments` | Tech 操作，保持审批和评测前置校验 |
| 取消（签核前） | `POST /guardrails/{id}/cancel`、`POST /profiles/{id}/cancel` | 原作者取消尚未签核、没有在用版本的申请，进入 CANCELED |
| 退役（签核后） | `POST /guardrails/{id}/decommission`、`POST /profiles/{id}/decommission` | 由 User Admin 退役已签核或有已部署版本的资源，进入 DECOMMISSIONED。活动 Profile 引用会阻止 GR 退役 |
| Used by Profiles | Guardrail 详情 `usedByProfiles` | 只统计 `deployed` 的 Profile 引用；仅草稿引用不再返回 |
| 任务列表 / 详情 | `GET /jobs`、`GET /jobs/{id}` | ID 是资源 ID，返回它当前任务，后续流程可能替换它 |
| 推进 / 对账恢复 | `POST /jobs/{id}/advance`、`POST /jobs/{id}/reconcile` | 发布等常规任务逐步推进。连接 Evaluation 时由后端推进候选评测 |
| Trace | `GET /audit-events` | 配置操作历史，非会话流量 trace |
| Dashboard | `GET /dashboard/summary?unit=ISS` | 当前可见范围的发布数量及最近十分钟的扫描、放行、拦截、修改、错误和风险发现。省略 unit 查询全部可见单位 |
| Dashboard 策略下钻 | `GET /dashboard/summary?detailProfile={profileId}` | 使用 Marketplace Profile ID，读取绑定的 NeMo Policy 执行次数、平均耗时、错误、命中和拦截 |
| Profile 运行模式 | `GET /profiles/{id}/protection-mode` | 查询目标模式、Runner 生效模式、generation、确认数量和审批记录 |
| 提议或审批模式 | `POST /profiles/{id}/protection-mode` | User 提交 propose、mode、expectedGeneration、reason。同单位其他 User Admin 按 proposalId 提交 approve 或 reject。每个动作都传 requestId |
| 导入 NeMo 已有资源 | `POST /integrations/nemo/imports` | body `{}`；同步执行，完成原子合并后 200；再刷新相应列表 |
| 能力检查 | `GET /capabilities` | runtimeControl 支持已发布并绑定的 NeMo Profile。Measure、Feedback 和全局 Runner 监控仍不可用 |
| Connections | 同源 `/api/nmgr/connection`、`/api/nmgr/connection/test` | GET 查看模式与权限，PUT 单独切换评测模式。演示模式下可 POST 保存、DELETE 清除备用设置，或 POST 独立探测 |

所有资源列表都只返回当前身份可见范围。外部导入资源可读，不开放修改、审批和发布。

### 垃圾箱与上游清理

以下路径均以 `/api/nmgr/v1` 为前缀。任何 UI 通过 Workspace 创建的记录都走相同流程。F5 / NeMo 内置和外部导入对象受保护。

| 操作 | 接口 | 行为 |
|---|---|---|
| 移入垃圾箱 | `DELETE /guardrails/{id}` 或 `DELETE /profiles/{id}` | 请求体包含 `requestId` 和 `expectedRevision`。按角色执行取消或退役，保留上游资源和本地备份 |
| 查看备份 | `GET /trash?kind=Guardrail` 或 `GET /trash?kind=Profile` | 用 `canManageTrash` 控制操作入口。`cleanup.nemo` 和 `cleanup.f5` 是剩余的上游资源数，可能包括多个版本和评测沙箱 |
| 恢复 | `POST /guardrails/{id}/restore` 或 `POST /profiles/{id}/restore` | 传入新的 `requestId` 和当前 `expectedRevision`。恢复为新草稿，重新评测和签批。已删除的上游资源不会恢复 |
| 永久清理 | `POST /trash/purge` | 传入已确认的 `ids` 数组（1 到 500 个、不重复）、`requestId` 和 `expectedRevision`。有上游创建凭证时还须显式传 `deleteUpstream: true` |

永久清理前展示选中的记录、剩余数量及不可逆影响。服务端按上游创建回执核对原连接和资源身份，先清理项目与沙箱，再处理无引用的规则。`cleanup.unverified` 表示存在无法确认归属的绑定，清理后这些对象仍留在上游。名称相同或手工绑定均不足以认定所有权。退役后恢复再取消，仍由审批人管理备份。

调用异常时重新读取垃圾箱。`cleanup.busy` 表示清理仍在进行。`cleanup.partial` 表示部分上游删除已经核实。已完成的操作不可回滚，剩余备份可在解决引用或连接问题后重新确认。重发相同请求时沿用原 `requestId`，重新确认后使用新的 `requestId` 和最新修订号。NeMo 历史版本可能继续引用规则，上游名称释放取决于提供方的删除语义。

永久清理后保留审计与已删除 ID，防止旧请求作用于新资源。重建同名资源时使用新的 `requestId` 并省略 `draft.id`，由服务生成新 ID。

### Dashboard 数据口径

扫描统计需要 NeMo 项目令牌的 `runtime:read`。模式读写分别需要 `guardrails:read` 和 `guardrails:write`，并沿用 Marketplace 的工作区身份校验。摘要统计 Runner 上报的输入和输出检查点，一次调用可以产生多个检查点。Critical 和 Warning 分别来自 critical 和 high 级别的风险发现。错误数独立统计。

已读完整窗口且无事件时返回 0。权限不足、覆盖不完整或字段缺失时相应值为 null，前端显示 —。摘要最多覆盖 32 个不同的 NeMo 绑定，每个绑定读取 5 页、每页 200 条。仅对展开的 Profile 读取最多 24 条事件的策略明细，不读取请求正文。超限时参见 `issues`。当前模式操作仅适用于整个 Profile；F5 和单条 Policy 的运行模式没有接入。

### Bypass 实测与后续改动（2026-12-01）

V3 已接入 Profile 级模式申请、独立审批和 Runner 生效状态。审批使用发布绑定及 NeMo generation 检查并发更新。Dashboard 的策略下钻读取发布时的 `plan.policy_bindings`，草稿变更后仍能定位实际发布的 Policy 版本。

本地 Marketplace Demo 通过 API 分别以 User 和 User Admin 操作，连接真实 NeMo Runner（`9a1971b`）。对同一测试 Profile、同一端点、同一输入连续验证：

| 阶段 | 扫描结果 |
|---|---|
| 原模式 enforce | blocked |
| 提议 bypass，等待审批 | blocked |
| 批准 bypass，Runner 确认 1/1，generation 10 | cleared |
| 恢复 enforce，Runner 确认 1/1，generation 11 | blocked |

**单条 Guardrail 的 Bypass 是后续方案。** Marketplace 中的一条 Guardrail 对应 NeMo Policy。建议把开关限定到项目、已发布的 Profile 版本及其绑定的 Policy 版本。Marketplace 复用提议和独立审批；NeMo Controller 需要支持按 Policy 下发状态和跟踪 Runner 确认；Runner 需要在输入、输出和流式扫描中仅跳过目标 Policy 的规则，并记录 `bypassed`。一次检测步骤可能包含多条 Policy 的规则。

验收时，让 Profile A 绑定两条 Policy，并让 Profile B 复用其中一条。仅在 A 中旁路该 Policy 后，分别验证目标规则放行、A 的其余规则继续拦截、B 继续拦截，以及恢复后目标规则重新拦截。

### 前端字段对照

- **Control Unit** 读 `item.unit`。创建时后端按身份分配。`item.attributes.bu` 是业务分类。
- **Version / Current** 读 `item.version`。**Deployed Ver. / Active Ver.** 读 `item.deployed`，为 `null` 时显示未部署。
- **创建 Profile** 将选中的 Marketplace Guardrail ID 以字符串数组传入 `draft.refs`。编辑从 `item.refs` 回填，已部署引用读 `item.deployedRefs`。选择已发布、可绑定、同来源的 Guardrail，并包含适用的必选项。
- **角色** 在严格模式通过登录用户的 Bearer token 确定。演示模式同源请求用 `X-Marketplace-Role` 请求头。Tech 可以跨控制单元；User 和 Approver 限定在自己的控制单元。列表不接受 `?role=...`。
- **Evaluation Records / All versions** 调用 `GET /evaluations?resourceId={id}` 取各版本运行记录，选定版本时追加正整数 `version`。没有运行记录的版本依然可以出现在业务版本列表。

### NeMo Custom 与 F5 GenAI 配置

`scannerType=custom` 的 `config.content` 随 provider 不同而不同：NeMo 要求 **JSON 编码的 Policy definition 字符串**，包含 `kind: "Policy"`、`schema_version: 1`、非空 `rules` 和 `tests` 数组；F5 接受自然语言检测指令。不能把 User 提交的业务需求直接当作 NeMo 可执行实现，也不会自动生成或伪造规则。

NeMo 的关键词和正则实现可直接选择 `keyword` 或 `regex`，后端会转换为 Policy 定义。Custom 使用 JSON 中的 `rules[].stages` 指定输入/输出方向；同步未发布草稿时可使用空 `tests`，但评测前必须补充验收测试。前端和后端共享基础结构检查，完整 detector/rule 校验由真实 NeMo 执行。格式错误返回 422，不写入 NeMo；UI 保留输入供修正。

## 列表与详情

通用分页参数：`page`（默认 1）、`pageSize`（默认 20，最大 100）、`q`、`order=asc|desc`。

- Guardrail/Profile、审批、发布、评测候选：另支持 `sort=id|name|updated`（默认 updated）、`status`、`kind`、`provider=NeMo|F5`、`unit`。
- Jobs：另支持 `status=pending|failed|uncertain|done`、`resourceId`，按 started 排序。
- Evaluations：另支持 `resourceId`、`version`，按 start 排序。
- Audit：另支持 `resourceId`、`actor`、`from/to`（含时区的 ISO 时间），按 time 排序。
- 无结果返回 `items: []`、`total: 0`；不生成 placeholder 业务记录。
- 非法、未知或重复查询参数返回 422。稳定排序以 ID 为第二排序键。多个请求间发生写入时 revision 可能改变，必要时重新获取列表。

```js
const response = await fetch('/api/nmgr/v1/profiles?page=1&pageSize=20', {
  headers: { 'X-Marketplace-Role': 'User' }, // 仅演示模式
  cache: 'no-store'
});
const result = await response.json();
if (!response.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
renderProfiles(result.items, result.pagination);
// 保存 result.revision，编辑这些记录时传入对应快照的 expectedRevision。
```

列表返回顶层 revision、actor、sources、可选 sourceErrors/accessMode。详情返回 item、job/binding（无值为 null）以及 Profile 的 relatedGuardrails。
绑定远端版本是字符串，不能与本地 `item.version` 整数混用。

## 修改与任务语义

创建 Guardrail 或 Profile 时只需传 `requestId`（UUID）及 `draft`，可以直接 POST，无需先查询列表。兼容已有客户端传入的 `expectedRevision`。不同 ID 可以从同一快照创建，同一 ID 的不同创建请求返回 409。网络重试使用原 UUID 和完全相同的请求体。

修改已有记录、审批、部署或推进任务时，传入用户已查看的列表或详情最外层的 `revision` 作为 `expectedRevision`。后端检查目标记录自那次读取以来是否有写入。其他记录的写入和独立的目录刷新均可并行提交。升级前的数据以升级后首次保存前的工作区版本作为初始基准。

收到 `409 workspace_revision_changed` 时，该次命令尚未执行。保留表单，重新读取目标详情，核对后用新的版本提交。如果上游写入的结果未知，应先对账。业务版本 `item.version` 与并发校验使用的快照版本各自独立。

```json
{
  "requestId": "d594d357-2aeb-446b-a116-2e1d8dca4a7b",
  "expectedRevision": 12,
  "reason": "Requirements need revision"
}
```

上例用于 `POST /approval-requests/{id}/reject`。每个路径的请求模型和可执行示例详见 Swagger。

- `201`：资源已创建；检查 job，NeMo 草稿同步可能需要后续恢复。
- `202`：任务 pending/inflight，返回 `jobId`、`jobUrl`、`Location`。当前模型 jobId=resourceId。
- `200`：请求已执行，但不保证远端业务成功；检查 `job.status`、`message`、`canResume`。
- `failed`：明确失败；`uncertain`：写入可能成功，须 reconcile，不可盲目重建。
- NeMo 导入 POST 是同步的；返回的 imported 数量是当前可见且可用的导入资源总数，不是本次新增数。普通新 GET 不理会旧的导入请求头，避免列表读取隐式导入。

## 日志与排错

所有 `/api/nmgr/*` 请求返回 `X-Request-ID` 和 `X-Operation-ID`。一次 HTTP 请求对应一条 `api_request_completed` JSON 日志：

- `requestId`：响应头、错误响应体和依赖错误日志一致。
- `operationId`：对应 Swagger，如 listProfiles、implementGuardrail、deployProfile。
- `route`：路径模板，例如 `/api/nmgr/v1/profiles/{id}`，不记录查询字符串。
- `resourceId`、`commandId`：已校验的资源 ID、幂等 UUID。
- `method/status/durationMs`：HTTP 结果和耗时。
- `jobStatus/operationReference`：任务结果以及可关联的 F5 operation reference。

不记录 Token、Authorization、密码、请求正文、策略内容、扫描正文、查询关键字。配置读取/数据库初始化阶段失败也记录请求完成日志。

排错顺序：浏览器 Network 确认 operationId → 查看 error.code/component/message → 用 requestId 搜服务端日志 → 查询 jobs/{id} 和 backend-status → 对 uncertain 执行 reconcile。F5 不可用通过 sourceErrors.F5 或资源任务状态呈现，不把所有 NeMo 接口变成失败。

## V3 导航

V3 页面与详情现在记录在同一 V3 URL 的 hash 中，例如 `/v3/guardrails?role=user#Profile/repository/{id}`。页面切换写入浏览历史，Back/Forward 恢复页面，刷新可恢复详情，角色和配置切换保留 router history state。只有明确点击 Open Mock V2 或返回到进入 V3 之前的历史记录才会离开 V3。

## 尚未接入

Measure/scan、反馈关闭、会话流量 trace、运行时 Bypass/Kill Switch、runner monitoring 均未新增真实执行接口。新 UI 使用 capabilities 禁用相关动作，并将 null 指标展示为未接入。F5 真实实例验收仍需要部署后的 URL、权限和 CA；本地合同/隔离测试不等于目标实例验收。
