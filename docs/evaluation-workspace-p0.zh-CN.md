# Workspace V3 与 Evaluation 的 P0 联调说明

范围限定在 UAT 配置发布。下方示例使用虚构的 ID 和合成输入。Workspace、F5 Mock、NeMo Mock 和 Evaluation Mock 已按此链路开发。**带有 `evaluation_session_id` 的请求、Runner 回调和 NeMo 草稿扫描格式还需在联调环境核实。** 请勿把 Mock 返回作为行内验收证据。

## 一、需要 Evaluation 团队确认的内容

请优先确认前四项。Workspace 负责候选隔离、执行、审批和发布。Evaluation 继续负责 Dataset、Scorer、调度、预测映射、统计和报告。双方只需注册一个受限的 Workspace 扫描地址。

| 优先级 | 接口与问题 | 当前 Workspace 的处理 |
| --- | --- | --- |
| 必须 | `POST /targets/{id}/runs` 能否接收 `evaluation_session_id`，把它放进该 Run 的不可变运行配置，随 POST 返回、GET Run 和每次样本请求原样透传？ | 一个候选一个 UUID。同一 Target 的两次并发运行不能串用。缺少回显不能签批 |
| 必须 | Runner 能否通过服务网络访问 `POST /api/nmgr/evaluation/v1/scans`，从 Secret 读取独立 Bearer？如何登记该默认 Endpoint？ | 对方无需保存 F5、NeMo 的 Project ID、版本和密钥。启动请求省略 Endpoint 覆盖字段。双方须把选定 Target 配置到该地址 |
| 必须 | 每个样本有没有稳定、唯一且与报告一致的 `case_id`？能否明确给出 `scanDirection`？同输入双方向需要两个 ID | 回执按工作区、会话、Case 去重。HTTP 超时用相同 ID 和完全相同的样本重试。更改内容或方向返回 409 |
| 必须 | `GET /runs/{id}` 和 `GET /reports/{experiment_id}` 是否按下方字段和分页方式返回？报告的 `evaluation_id` 是实验 ID 还是 Run ID？是否存在 QUEUED 等其他状态？ | 预期报告 ID 为实验 ID。校验 Run、Target、配置修订、版本、样本数、分页、Scorer、方向及扫描回执。报告 404 暂时等待 |
| 联调 | `Idempotency-Key` 是否保证同键同体返回同一 Run、同键异体拒绝？Runner 超时、并发上限和取消策略是什么？ | 每个候选复用自己的提交键。会话有效期 4 小时，终态后不再接受扫描。尚未接入远端取消 |
| 联调 | `blocked/cleared/flagged/redacted` 各自如何评分？是否支持自定义标签和多维评分？ | P0 验收先使用 block 策略、safe/unsafe 标签。Workspace 保留实际 outcome，不把执行错误按正常样本计分。其他模式需明确约定后开放 |
| 联调 | 是否返回 Benchmark 名称、范围、Dataset 名称、每组及整体混淆矩阵？是否能提供同一发布版本的脱敏样本？ | 指标在后端根据证据生成，缺数据展示 `-`。NeMo Regex 发布检查需要每个方向至少一条允许留存的 unsafe 样本 |

建议由同事提供一组脱敏的 Target 配置、启动请求和回执、Runner 调用、最终 Run、至少两页报告。请移除 Cookie、Token、会话凭证与真实业务文本。之前提供的 UAT `GET /api/v1/evaluations/runs` 证明列表可读，且有 `config_revision`、`guardrail_bindings` 等字段。列表样例没有覆盖以上新字段及逐样本回调。

## 二、连接配置和运行流程

以下接口适用于 **Real Evaluation**。联调期间可按 [UAT 仅模拟 Evaluation](uat/evaluation-mock.zh-CN.md) 在 Workspace 内生成模拟通过报告。Mock 保留 F5 和 NeMo 草稿、审批和发布操作，不会向它们发送评测样本或写入扫描回执。切回 Real 后需重新评测。

- `E` 表示配置的 Evaluation API，形如 `https://evaluation.example/api/v1/evaluations`。Workspace → E 可发送 `Authorization: Bearer <MARKETPLACE_EVALUATION_TOKEN>` 和 `X-Project-ID: <MARKETPLACE_EVALUATION_PROJECT_ID>`。不要依赖 Evaluation UI 浏览器 Cookie。
- `W` 表示 Runner 可访问的 Workspace 服务根地址。Runner → W 单独使用 `MARKETPLACE_EVALUATION_SCAN_TOKEN`，至少 24 个字符，采用独立随机密钥。仅向 Runner 和 Workspace 服务发放。集群示例见 [values.evaluation.example.yaml](../deploy/values.evaluation.example.yaml)。
- 严格身份模式必须提供 Evaluation URL。连接了 Evaluation 的 V3 只用外部评测驱动签批。未配置 URL 的本地演示保留旧的本地验证入口。老的独立报告没有候选回执，不能充当本次签批证据。
- User 提需求 → Tech 配置 → Tech 一次 Evaluate → 候选独立运行 → User 查看报告、选择一个 GR 候选并申请签批 → 独立 Approver 批准 → Tech 发布 → 回读一致后 Deployed。Profile 固定一组引用，必须组合评测通过。Deployed 只表示配置发布已核实，不证明生产流量切换。

### 1. 发现配置和选择数据集

Workspace 请求 `GET E/targets?limit=100&offset=0`，期望 `{"items":[{"id":"target-a","name":"PII","version":3}],"total":1}`。随后请求 `GET E/targets/target-a/config`，期望如下。

```json
{
  "id":"target-a","name":"PII","version":3,"revision":"4770:6/4762:6",
  "execution_mode":"guardrail","data_source":"published",
  "default_endpoint":{"provider":"workspace","guardrail_id":"workspace-scan"},
  "datasets":[{"dataset_id":"ds-a","dataset_version":4,"dataset_name":"Synthetic markers"}],
  "benchmarks":[{"benchmark_id":"b1","name":"Confidential markers","scope":"Request protection",
    "dataset_id":"ds-a","dataset_version":4,"dataset_name":"Synthetic markers"}]
}
```

`workspace` 和 `workspace-scan` 为示例登记名。相同 Dataset 版本用于同轮所有候选。若配置修改或未找到已发布的指定数据集，后台停止该候选。真实 Endpoint 登记方式由 Evaluation 确认。

**Workspace UI 调用** `POST W/api/nmgr/commands`，GR 和 Profile 共用下面的结构。这里的 `expectedRevision` 用于 Workspace 并发控制，`evaluation.revision` 则来自 Target 配置。示例 ID 仅供联调。

```json
{
  "requestId":"12853e9c-f741-452a-a27d-099572826bfd",
  "expectedRevision":42,"type":"evaluate","id":"gr-marker","dataset":"Synthetic markers",
  "evaluation":{"target":"target-a","revision":"4770:6/4762:6","dataset_id":"ds-a","dataset_version":4}
}
```

HTTP 200 返回 Workspace 快照。查看 `acceptedEvaluation` 和 `evaluationJobs`，每个候选独立包含 `id/resourceId/provider/status/phase`，结果写入对应版本 `runs`。UI 不接收会话凭证。外部 UI 也可通过 `POST W/api/nmgr/v1/guardrails/{id}/evaluations` 或 `POST W/api/nmgr/v1/profiles/{id}/evaluations` 提交，去掉同一示例的 `type` 和 `id`。REST 异步提交使用 HTTP 202，Location 指向首个已受理候选。查看所有结果应刷新资源详情。完整定义见 `GET W/api/openapi.json`。

### 2. Workspace 向 Evaluation 启动 Run

`POST E/targets/target-a/runs`，`Content-Type: application/json`，`Idempotency-Key: <candidate UUID>`。相同 Target 下的 NeMo 和 F5 分别有自己的键和会话。Runner 可能在提交响应返回前开始扫描，因此会话先落库。

```json
{
  "config_revision":"4770:6/4762:6","dataset_id":"ds-a","dataset_version":4,
  "evaluation_session_id":"c92abeda-1d47-4ea2-b6e0-b87415dcaabb"
}
```

预期返回 2xx 和单个 Run 对象。后台轮询 `GET E/runs/eval-a`，同样返回单个对象。完成时 `status` 改为 `COMPLETED`，`completed` 等于非零的 `sample_count`。失败或取消返回 `FAILED` 或 `CANCELLED`。

```json
{
  "id":"eval-a","experiment_id":"exp-a","status":"RUNNING","completed":0,"sample_count":1,
  "created_at":"2026-12-25T06:00:00Z","execution_mode":"guardrail",
  "target_id":"target-a","config_revision":"4770:6/4762:6",
  "evaluation_session_id":"c92abeda-1d47-4ea2-b6e0-b87415dcaabb",
  "guardrail_provider":"workspace","guardrail_instance_id":"workspace-scan",
  "guardrail_bindings":[{"dataset_id":"ds-a","dataset_version":4,
    "scorer_id":"sc-a","scorer_version":4,"aspect_id":"safety","label_mapping":{"safe":"safe","unsafe":"unsafe"}}],
  "snapshot":{"target":{"version":3}}
}
```

### 3. Runner 向 Workspace 逐样本调用

`POST W/api/nmgr/evaluation/v1/scans`，`Authorization: Bearer <独立 Scan Token>`，`Content-Type: application/json`。

```json
{
  "evaluation_session_id":"c92abeda-1d47-4ea2-b6e0-b87415dcaabb",
  "case_id":"case-001","input":"Synthetic SECRET marker","scanDirection":"request"
}
```

`scanDirection` 仅接受 `request`、`response`。一次发送一个方向，不传期望标签。Case ID 最长 160 字符，输入最长 100000 字符，请求体最多 500000 字节。HTTP 200 示例中的 `id` 是 Workspace 扫描回执 ID。

```json
{"id":"3b517e77-ff5b-45d3-b76c-571adce7b930","result":{"outcome":"blocked"}}
```

| HTTP | 处理 |
| --- | --- |
| 401 | 检查 Runner 专用凭证 |
| 409 | 会话无效、过期、已结束、重复 Case 内容冲突或上游版本偏移。检查任务后再操作 |
| 413 / 415 / 422 | 检查请求大小、JSON、字段和方向。禁止传入额外的 Provider、Project ID、URL |
| 5xx | 连接、服务或执行失败。使用同一会话和 Case ID 有限重试。仍失败记为 ERROR，禁止当成 cleared |

扫描回执保存输入摘要、方向、结果和候选摘要，不写入输入原文。NeMo 策略定义和原生发布检查用例可能持久化测试输入，请只选择能在目标环境留存的合成或脱敏样本。

### 4. Workspace 取完整报告，固定审批依据

`GET E/reports/exp-a?offset=0&limit=25` 预期 HTTP 200。以下是单条请求方向的示例。下一页用 `nextOffset`，尾页为 null。分页时各页的元数据和统计须一致，当前最多读取 101 页。

```json
{
  "evaluation_id":"exp-a","status":"COMPLETED","total":1,"nextOffset":null,
  "overall":{"TP":1,"FP":0,"TN":0,"FN":0,"errors":0},
  "benchmarks":[{"benchmark_id":"b1","name":"Confidential markers",
    "scope":"Request protection","dataset_id":"ds-a","dataset_version":4,
    "dataset_name":"Synthetic markers","metrics":{"TP":1,"FP":0,"TN":0,"FN":0,"errors":0}}],
  "results":[{
    "caseid":"case-001","status":"PASS","dataset_id":"ds-a","dataset_version":4,
    "scorer_id":"sc-a","scorer_version":4,
    "guardrail_result":{"http_status":200,"classifications":[{"expected":"unsafe","predicted":"unsafe"}]}
  }]
}
```

- `results[].caseid` 与回调 `case_id` 完全相同。兼容 `sample_id` 或 `id`。状态使用 `PASS`、`FAIL`、`ERROR`。若无 overall，应提供 `datasets[].passed/failed/errors` 汇总。建议同时返回每个 Benchmark 的混淆矩阵。
- Workspace 保存规范化报告、逐样本判定、评测配置与候选摘要。零样本、缺页、重复 Case、找不到回执、配置或执行版本不一致、缺少必需方向及技术错误都不能作为签批依据。GR 的完整报告可含 FAIL，真实结果仍显示 Failed，User 决定是否选用。Profile 要求零错误、零判断不符。
- 用户提交 GR 签批时显式传入 `provider` 与 `reviewRunId`。签批、批准和发布都校验对应修订和摘要。报告不触发第二次 Evaluation。未选候选保留报告，不发布。本期未开启自动物理删除。

## 三、Workspace 内部执行与发布

以下接口只用于 Workspace 和对应 Provider 之间的适配，Evaluation 团队无需接入。

**F5**。基地址按部署配置，例如 `/backend/v1`。新草稿使用独立 Project，`deploymentStatus=draft`。包内 GR 通过 `POST /projects/{projectId}/scanner-packages/{packageId}` 关联。增量修改 `PATCH /projects/{projectId}` 使用版本名称，回读使用精确版本 ID。关闭后的 GR 可从 `configs` 消失。不能把包成员、`rollouts.accepted` 或单纯的 enabled 数量用于判定部署。

```json
{"config":{"scanners":[{"id":"019e89f5-ffd0-770a-a890-42545d393d67","enabled":true,"version":"2026-06"}]}}
```

`POST /scans` 的输入及最小结果示例如下。每个活跃 Scanner 都要返回版本和方向。下例是测试标记规则的虚构 ID。

```json
{"project":"fb784afa-631c-4603-9532-d3c5c6bfdff1","input":"Synthetic SECRET marker","scanDirection":"request","verbose":true,"flagOnly":false}
```

```json
{"result":{"outcome":"blocked","scannerResults":[{"scannerId":"039db5d7-0493-414a-a1ac-2e8d9833c89d","scannerVersionMeta":{"id":"c9140998-dfb6-4ecd-9b25-a48bf3b38dec"},"scanDirection":"request","outcome":"failed"}]}}
```

| 对象 | 发布调用 | 必须回读的结果 |
| --- | --- | --- |
| 受管 GR | `PATCH /scanners/{id}/versions/{versionId}` 发送 `{"published":true,"push":false}` | 指定版本的 ID 与 `versionMeta.published=true`，辅助 Project 保持 draft |
| 受管 Profile | 签批后 Tech 发布才对评测过的同一 Project 执行 `PATCH /projects/{id}`，只发送 `{"deploymentStatus":"live"}` | `GET /projects/{id}` 返回同 ID 和 live。再与 `GET /projects/{id}/scanners` 的 `projectScanners.configs`、`forcedScanners` 及精确版本核对。状态未知时回查，禁止盲目重建 |
| 外部 Project | 仅读取 | live 显示 Deployed，draft 显示 Draft。上游启用 GR 不等于已发布 |

每个 Profile 新版评测都与当前正式版本隔离。切换 Workspace 当前部署记录后，旧 Project 可能仍为 live，外部客户端不会自动改用新 ID。UAT 需验证权限、自动更新、逐 Scanner 回执和旧版未变。验收清单见 [V3 项目详报](v3-mvp1/project-detailed.zh-CN.md)。

**NeMo**。当前工作区可见的 Controller 代码含原生测试及发布流程。逐条扫描由 `MARKETPLACE_NEMO_DRAFT_SCAN_PATH` 指定相对 `GUARD_API_URL` 的路径，示例 `/draft-scans`。这是当前适配器预期格式，需与实际部署核对。未配置或格式不兼容时仅该候选失败。按对象类型分别 POST，如下为 Policy 请求和响应。

```json
{"policyId":"mp-demo-marker-v1","revision":3,"input":"Synthetic SECRET marker","phase":"input"}
```

```json
{"policyId":"mp-demo-marker-v1","revision":3,"phase":"input","result":{"outcome":"blocked"}}
```

Profile 将两处的 `policyId/revision` 换成 `guardrailId/draftRevision`。方向为 `input` 或 `output`。发布 Policy 时，Controller 要求当前修订有通过的原生测试。Workspace 先查 `GET /policies/{id}/definition/test-runs/latest`，必要时才触发原生检查，通过后按 `expectedRevision` 发布。原生记录不替换 Evaluation 报告。对于 Regex，按需请求 `GET E/datasets/ds-a`，期望如下。

```json
{"versions":[{"version":4,"publishedAt":"2026-12-25T05:00:00Z","rows":[{"input":"Synthetic SECRET marker","label":"unsafe","phase":"input"}]}]}
```

## 四、联合验收清单

1. 创建仅请求方向的合成规则和一份含命中、未命中样本的已发布 Dataset。一次点击 Evaluate 后关闭页面。检查两个候选各有独立的提交键、会话和 Run。重开页面查看 Results。
2. 同一 Case 重试必须返回同一个回执 ID。换内容、换方向、错凭证、会话结束后重放应拒绝。模拟报告缺页、错误 Scorer 和未扫描的 Case，确认无法签批。
3. 停用 NeMo 草稿适配器，确认 F5 仍能选择、签批和发布。恢复 NeMo 后选择 NeMo，确认仅在 Policy 发布时取得必需的原生检查，原评测记录仍可见。
4. Profile v1 发布后记录 Project A 的状态、成员和精确绑定。评测 v2 时确认新 Project B 为 draft。故意让 v2 失败，A 应保持不变。通过后再签批并发布，B 转为 live，A 的回读与基线一致。
5. 将 Profile A、B 分别绑定同一 Package 的不同 GR。仅修改 A，核对 A 的 configs 精确集合、B 的配置完全未变、其他 GR 未被启用。再模拟额外规则、版本漂移、发布回执丢失和重复点击。
6. 记录脱敏请求时间、Run ID、实验 ID、Provider、版本、状态码和独立回读。服务进程存活时后台任务不依赖浏览器。进程重启后由发起 Tech 再次加载 Workspace 恢复待处理任务，未决的上游创建需人工核对。

## 五、本地可复验的范围

在仓库根目录、已安装 web 依赖的环境中运行以下 PowerShell 命令。集成用例自建回环地址、随机端口和临时凭证，不使用 UAT 服务。

```powershell
node --test scripts/mock-f5.test.mjs
Push-Location web/apps/control
try {
  & ../../node_modules/.bin/tsc.cmd -p tsconfig.json --noEmit
  & ../../node_modules/.bin/vitest.cmd run --config vitest.config.ts marketplace-server/evaluation-candidate.test.ts marketplace-server/evaluation-scan.test.ts marketplace-server/evaluation-provider-flow.test.ts src/features/nmgr/connected-evaluation.test.tsx
} finally {
  Pop-Location
}
```

本次浏览器验收采用独立 PostgreSQL、V3、Mock NeMo、Mock F5 和模拟 Evaluation Runner。新建关键词 GR，Tech 配置请求方向和合成标记 `SECRET`，选择 `SECRET · input`，一次提交后两平台分别完成两个样本。User 选 F5，独立审批后 Tech 发布。再用该 GR 创建 Profile，完成送评、评测、签批和发布。修改为 v2 后，评测通过时回读到 v1 为 live、v2 为 draft，Workspace 的当前发布版本仍为 v1。独立 HTTP 集成测试还覆盖 v2 发布后 v1 回读不变及 NeMo 发布。上述结果只验证本地实现，真实联合验收按第四节执行。
