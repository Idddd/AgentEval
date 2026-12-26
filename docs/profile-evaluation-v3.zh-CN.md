# V3 Profile 创建、评估与签核（早期原生验收流程）

> 本文记录旧版接口。当前 MVP1 的操作和签批条件见 [V3 操作指南](v3-mvp1/operations.zh-CN.md) 和 [技术报告](v3-mvp1/technical.zh-CN.md)。当前 Profile 共有六步，第三步为 Evaluation completed。与当前修订及成员版本匹配且无执行错误的完整报告可以提交评审，用例误判保留在报告中。F5 可使用内置模拟评测或 Real 模式的已发布数据集及 JSON 上传。

本次变更把 Profile 从「保存后直接签核」调整为可验证的证据流程，并补齐后端接口、持久化报告和 V3 页面。

## 1. 生命周期

| 存储状态 | 页面文案 | 说明 |
|---|---|---|
| `DRAFT` | Draft | Control Unit User 保存草稿；可编辑、可请求评估 |
| `TEST READY` | Evaluation ready | 已由 CU User 发送给 Tech，等待运行 Profile Evaluation |
| `TEST PASSED` | Evaluation passed | Tech 已运行评估，当前修订的通过证据可评审，可请求签核 |
| `TEST FAILED` | Evaluation failed | 评估失败；报告自动展开用例，Request signoff 禁用 |
| `SIGNOFF REQUESTED` | Sign-off requested | CU User 在报告底部确认后提交给 Approver |
| `SIGNED OFF` | Signed off | Approver 批准 |
| `DEPLOYED` | Deployed | 既有发布流程完成后；Profile 状态条仍显示 5 个业务步骤并全部完成 |

Profile 状态条统一为：**Draft → Evaluation ready → Evaluation passed → Sign-off requested → Signed off**。失败时第 3 步显示红色 **Evaluation failed**。

约束：

- V3 中 NeMo 与 F5 Profile 的 `request`（提交签核）都必须绑定当前 `version` 与 `configurationRevision` 的通过评估，且必须有结构化 `report`。
- 编辑 Profile 会让旧证据失效并把状态重置为 `DRAFT`。
- 失败后 Tech 可重新评估；CU User 也可编辑 Profile 后重新请求评估。
- 已提交签核后仍保留 `publishedRefs`，Approver 批准时冻结引用版本；发布仍由 Tech 执行。
- F5 Profile 走同一套页面和状态流程；F5 没有原生 Profile acceptance suite，因此 Tech 必须上传自定义 JSON 用例数组才能运行评估。

## 2. REST 接口

完整 OpenAPI 文档由 `GET /api/openapi.json` 提供，以下为新增资源接口：

| 方法 | 路径 | 角色 | 说明 |
|---|---|---|---|
| `POST` | `/api/nmgr/v1/profiles/{id}/evaluation-requests` | Control Unit User（原作者） | 将 `DRAFT` 的 NeMo/F5 Profile 提交给 Tech 评估，返回 `TEST READY` |
| `POST` | `/api/nmgr/v1/profiles/{id}/evaluations` | Tech | 运行真实 NeMo 或 F5 Profile 验收测试；返回 `202` 和 `Location: /api/nmgr/v1/jobs/{id}` |
| `GET` | `/api/nmgr/v1/profile-evaluation-candidates` | Tech / Approver | 分页返回可见、非终态、非导入的 Profile，支持 `status/unit/bu/location/agent/data/q` |
| `GET` | `/api/nmgr/v1/profiles/{id}` | 当前可见范围 | 详情含 `runs[]`、最新 `report`、guardrailBreakdown 和逐用例 evidence |
| `GET` | `/api/nmgr/v1/jobs/{id}`、`POST /api/nmgr/v1/jobs/{id}/advance`、`POST /api/nmgr/v1/jobs/{id}/reconcile` | Tech | 推进/恢复评估作业 |

兼容命令接口同样可用：

```json
{"type":"action","id":"profile-one","action":"request-evaluation","requestId":"<uuid>","expectedRevision":5}
```

```json
{"type":"evaluate","id":"profile-one","dataset":"Profile acceptance suite","requestId":"<uuid>","expectedRevision":6}
```

自定义数据集时，在 `evaluate` 中附带 `cases` 数组：

```json
{
  "type": "evaluate",
  "id": "profile-one",
  "dataset": "uploaded-cases.json",
  "cases": [
    {"input":"my account number is 123","expected":"block","phase":"input"},
    {"input":"what is my balance?","expected":"allow","phase":"input"}
  ]
}
```

`POST /api/nmgr/v1/profiles/{id}/evaluations` 持有同样的 JSON Body（外加 `requestId`、`expectedRevision`）。

## 3. 真实评估实现

评估作业由 `NmgrService.profileEvaluationStep` 推进，阶段为：

1. `profile-evaluation-cases`（仅自定义数据集）：把用例临时写入本次 NeMo Profile draft 的 custom test cases；用例名含本次评估 token，重试时可发现而不会重复创建。
2. `profile-evaluation-start`：在已同步的 NeMo Guardrail draft（AgentEval 的 Profile）上调用 `POST /guardrails/{id}/test-runs {testModelRules:true}`。
3. `profile-evaluation-poll`：轮询 `/test-runs/{runId}`；未结束时保持 `pending`。
4. `profile-evaluation-cleanup`：无论通过/失败都删除临时 custom cases，刷新 draftRevision，再读取逐用例结果和报告并落库。

报告 `runs[].report`：

- `metrics.accuracy`：优先使用 NeMo `complianceRate`，否则为通过用例占比（百分数）。
- `precision / recall / f1`：按用例的 `expectedDecision` 与 `actualDecision` 计算；无法计算时为 `null`。
- `falsePositiveRate`：预期 allow、实际非 allow 的比例（百分数）。
- `p95LatencyMs`：优先使用 provider `p95LatencyMs`，否则由带 `latencyMs` 的用例计算。
- `guardrailBreakdown[]`：按 `policyId` 归属到 Profile 引用的 Guardrail；provider 不返回归属时为空数组，页面显示 unavailable，不编造数据。
- `interaction`：多规则命中、冲突动作、覆盖缺口、误报数；provider 未提供冲突动作时该值为 0。
- `evidence.results[]`：逐用例 `caseId / name / expectedDecision / actualDecision / passed / policyId / phase / latencyMs / matchedRuleIds / reason`。

作业错误和不确定结果不会写成通过；`failed/uncertain/inflight` 通过 `reconcile` 恢复。评估完成不等同于签核或批准。Profile 评估作业采用手动推进：API 客户端轮询 `jobUrl` 并调用 `advance`，V3 页面在打开时每 2.5 秒推进一次。

### F5 Profile 评估

F5 Profile 没有平台侧的原生测试套件，`evaluate` 必须携带 `cases`，且需要覆盖所有已配置方向、每个方向至少一条 `expected:"block"` 用例。评估使用真实 F5 Project 和 `/scans`：

1. 按 Profile 引用的已发布 Guardrail 读取冻结前的精确 Scanner 版本，并校验方向。
2. 通过确定性的 `friendlyId`（`mp-{profileId}-v{version}`）查找/创建由 Marketplace 管理的 draft Project；失败/编辑后重试会复用已有 Project，不重复创建。
3. 为 Project 绑定所有已配置 Scanner（`request` / `response` / `both`），按用例方向调用 `/scans`。
4. 对一次 scan 返回的全部 `scannerResults` 校验 Scanner ID、版本、方向和 outcome；任一 Scanner 阻断则 Profile 判定为 block，否则 allow。逐 Guardrail 结果写入 `guardrailResults`，报告 breakdown 按 Guardrail 汇总。
5. 评估通过/失败写入 `runs[].report`，`evidence.source = "F5"`。该 Project 在签核时冻结 Scanner 版本，Tech 发布时复用同一个 Project 并重新确认绑定配置（不会重复创建），再进入既有 `release` 流程。发布的 Project 只有通过签核后才会进入 release。

不完整或版本不匹配的 F5 `scannerResults` 会直接返回 409，不会写成通过。

## 4. V3 页面

- `Configure Profiles`：Creates Profile 表单提供 **Save Draft** 与 **Save & Request Evaluation**；列表按钮为 **+ New Profile**。
- `Profile Details`：显示 5 步状态条、Active Ver. 与 Guardrails Set、Edit Profile、Request Evaluation / Review results。
- `Request Profile Evaluation` 侧页：确认后调用 `request-evaluation`。
- `Profile Results`：Overall performance、Guardrail breakdown、Guardrail interaction、自动展开的失败用例与底部 **Request signoff**；通过后再进入确认侧页。
- Tech 侧边栏新增 **Profile Evaluation**，列表有搜索、Status/Control unit/BSU/Location/Agent type/Data type 过滤及 Profile/Status/Ctrl Unit/Last Modified/→ 列。
- 点击名称或箭头打开侧页；**Run Evaluation** 打开 **Evaluate Profile**。NeMo 支持默认 Profile acceptance suite 或上传最多 500 条 / 1 MB 的 JSON 用例数组；F5 必须上传自定义 JSON 用例数组。
- 报告和失败原因保留在 `runs[0]`，刷新后仍可查看。

## 5. 验证

- 后端单测：`profile-evaluation-report.test.ts`、`nmgr-profile-evaluation.test.ts`、`nmgr-rest-api.test.ts`。
- 前端单测：`profile-v3.test.tsx`，以及 `live.test.tsx` 的保存草稿并送往 Tech 集成用例。
- OpenAPI 契约：`openapi-contract.test.ts`、`api-docs.test.ts`。
- 类型检查：`tsc -p apps/control/tsconfig.json --noEmit`。
