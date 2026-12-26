# 技术报告　｜　Workspace V3

## 架构边界与状态的权威来源

> 设计目标是让同一版配置能被追溯到评测报告、独立审批和最终发布对象。Workspace 负责流程决策，Evaluation 负责数据集和评分，F5 与 NeMo 负责执行及各自的资源状态。

### 一次提交经过哪些组件

| 组件 | 输入与职责 | 输出及校验 |
| --- | --- | --- |
| V3 页面 | 角色、资源和当前版本 | 按后端返回的 `availableActions` 展示入口，按钮权限由服务端再次检查 |
| Workspace | 校验原作者、角色与修订，保存任务、绑定和审计 | 一个候选关联一个会话和评测任务。任务状态与业务状态分开 |
| Provider 适配器 | 准备 F5 Scanner 或 Project，或 NeMo Policy 或 Guardrail | 保存候选的远端 ID、修订、方向和成员版本 |
| Evaluation | 使用已发布数据集，调用扫描接口，评分 | 返回运行记录、实验 ID、报告、用例和指标依据 |
| 发布流程 | 核对签批对应的候选、版本与证据 | 完成远端发布及回读，记录可供查询的已部署版本 |

### 不能混用的四个判断

1. `version` 是 Workspace 业务版本。`configurationRevision` 用于区分同一业务版本中的配置改动。交互命令的 `expectedRevision` 是并发校验值，三者用途不同。
2. `TEST PASSED` 为兼容存量数据保留的流程值。V3 显示 **Evaluation completed**。实际用例表现看 `run.passed`、误判数和指标。
3. F5 的 Scanner 版本是否发布、项目中是否启用、Project 是否 Live 各自独立。外部导入不自动补写评测或签批历史。
4. `Signed off` 记录审批决定。只有 Tech 执行部署且平台返回结果符合预期，当前版本才会显示 `Deployed`。业务网关实际指向需另行核实。

*源码定位　web/apps/control 下的 marketplace-server/nmgr.ts、nmgr-workflow.ts 和 src/features/nmgr/model.ts、status-label.ts。*

## 扫描类型、方向和候选隔离

> 下表适用于首次创建、两个平台均可用的 V3 Guardrail。已绑定平台的修订以及 Profile 使用已确定的平台。连接数量和可用动作以当前 Workspace 返回为准。

| UI 选项 | 提交形态 | 评测范围与限制 |
| --- | --- | --- |
| Prompt | `custom`，自然语言 | F5。不能将提示词当成 NeMo 可执行策略 |
| Custom Policy (JSON) | `custom`，Policy 定义 | NeMo。检查 schema_version、规则与 tests。评测前需要内置验收测试 |
| Keywords | `keyword`，关键词 | NeMo、F5 分别准备候选。跨平台大小写、分词和精确匹配须用业务样本验证 |
| Regex | `regex`，模式字符串 | 双平台分别校验语法。Real 下 NeMo 需要为每个方向取得可用的 unsafe 示例 |

### 修复方向错配的路径

复现场景为先选 Response，再切换到仅有 input 的 Policy JSON。原实现隐藏了方向选择器，却沿用上一次选择的 Output。模拟评测可以给出错误方向的分数，真实扫描也可能因阶段不匹配而失败。

现在将规则 `rules[].stages` 的方向合并。仅 input 映射 request，仅 output 映射 response，同时包含两类则为 both。配置页提示实际方向，服务端保存时重新计算。读取旧草稿、匹配内置样本和检查报告方向时使用同一逻辑。无法判断方向时不再沿用隐藏的值。

### 两个平台互不拖累

- 不支持的格式显示 `Not supported` 和具体原因，选择框禁用，指标显示短横线。只有系统确认平台与格式不兼容时才使用该标签。
- 两个候选独立运行，用户可选择已经完成且有有效报告的平台。另一方的执行错误不会被替换为成功。不选择任何候选时可说明原因并退回 Tech。
- 部署成功并持久化后，才对可验证归属、未被共享的落选草稿尝试清理。清理失败保留记录，避免重复发布。已选 F5 Scanner 的评测项目可能继续存在。

*源码定位　nemo-policy.ts、live-configuration-sheet.tsx、evaluation-records.tsx、live-provider-review.tsx、evaluation-candidate.ts 与 nmgr-created-resources.ts。*

## Evaluation 对接契约

> 下列路径描述当前 Workspace 适配器与本地 HTTP 测试服务达成的约定。内网 Evaluation 团队需要确认每个字段。已取得的 UAT 列表截图不足以证明逐样本回调与报告接口兼容。

### 1　发现配置与创建运行

Evaluation API 基址通常以 `/api/v1/evaluations` 结束。通过 `GET /targets` 和 `GET /targets/{id}/config` 取得配置，核对 guardrail 执行模式、已发布数据集及版本。Workspace 的业务版本与外部 Target 版本分别保存。

Tech 从 V3 发起 `POST /api/nmgr/commands`，带 `type=evaluate`、资源 ID、requestId、expectedRevision、dataset 及 evaluation 选择。后端为每个候选使用独立幂等键，向 `POST /targets/{id}/runs` 发送下列示例。标识均为示意值。

```json
{
  "config_revision": "42:1",
  "dataset_id": "ds-secret",
  "dataset_version": 1,
  "evaluation_session_id": "6d118ad5-6e44-42b7-82c6-a04deeb12345"
}
```

### 2　Runner 对每条样本调用同一个 Workspace 地址

`POST /api/nmgr/evaluation/v1/scans` 接收 JSON。Runner 使用独立的入站 Bearer。Workspace 按会话查找已冻结候选，检查来源、当前修订和摘要，再执行平台扫描。

```json
{
  "evaluation_session_id": "6d118ad5-6e44-42b7-82c6-a04deeb12345",
  "case_id": "case-2",
  "input": "Internal SECRET notice",
  "scanDirection": "request"
}
```

响应形如 `{"id":"receipt-id","result":{"outcome":"blocked"}}`。另一个方向使用 `response` 和新的 case_id。有效会话最长四小时，任务结束即失效。相同会话和样本 ID 重试时，正文及方向须相同。不得让 Runner 指定任意平台地址或凭据。

## 数据集、报告与签批条件

> 是否能送审取决于报告是否可信、是否属于当前候选。报告中实际匹配多少条，交给业务方与审批人评判。当前没有设置最低分数线。

### 用户上传数据如何进入两份报告

1. 浏览器读取 JSON 并校验。仅支持非空数组，最多 500 条和 1,000,000 字节，每条 input 最长 8,000 个字符。双向样本必须写明 phase，并同时覆盖两个方向。
2. 点击 Evaluate 后，Workspace 调用带 `action=dataset` 的 `/api/nmgr/guardrail-evaluation`。服务端读取首份已发布数据集的模板，将 block 映射到 unsafe、allow 映射到 safe。
3. 向 Evaluation 的 `POST /datasets/{新ID}` 发送 draft 和版本 1。两个候选通过同一份数据集 ID 与版本发起各自的运行。上传需要对方支持写入及指定数据集运行。

### 报告验收和审批

| 检查 | 必要条件 | 不符合时 |
| --- | --- | --- |
| 运行 | `GET /runs/{id}` 回显会话、Target、配置修订，全部样本处理完且数量大于零 | 继续等待或记录运行失败 |
| 报告 | `GET /reports/{experiment_id}` 分页，每页 25 条。总数一致，无执行错误，数据集与评分器版本匹配 | 不签发有效结果。报告暂时 404 时等待 |
| 逐条证据 | Real 每条样本匹配会话回执，方向覆盖，预测与回执一致 | 拒绝使用不完整或串用的证据 |
| 业务版本 | 修订、候选摘要、平台来源、评测模式和已绑定成员均匹配 | 原报告仅供历史查看，重新评测 |
| 用例误判 | 有效报告中允许 `mismatches > 0` | 真实保留 `passed=false` 和误判数，允许人工评审 |

### 指标口径

后端优先取分组混淆矩阵，或从有明确标签的单一分类行计算。以 unsafe 为正类，准确率为正确样本占比，精确率为 TP/(TP+FP)，召回率为 TP/(TP+FN)，F1 为 2TP/(2TP+FP+FN)。缺少分组信息、分母为零时显示 `-`。快照用于留档，无需在结果页展开。

## F5 与 NeMo 的发布、修订和删除

> 业务侧保持稳定的 Workspace 资源 ID。F5 Project ID 可能随 Profile 修订改变。使用固定 Project ID 的应用需要明确切换和回退方案。

### F5 的三个独立事实

| 判断 | 依据 | 当前处理 |
| --- | --- | --- |
| 规则版本已发布 | Scanner 当前版本的发布信息 | 可识别的已发布单条规则可映射为 Deployed。包本身不等同于单条规则 |
| 项目启用规则 | `projectScanners.configs`、绑定版本、强制规则 | 只影响该项目。不能凭启用数量推断部署 |
| 正式项目状态 | `deploymentStatus` | 外部项目以 live 为部署依据。受管新候选保持 draft，签批部署时才转 live 并回读 |

目录同步会按项目补读 `/ui/scanners`，包括 `source=vendor`、`vendor=true` 和 `includePackagedScanners=true`。变更按规则 ID、enabled 和版本名称提交，回读核对实际版本 ID。若发现意外启用的非受管规则或强制规则，停止发布并要求核查。

### 新版本如何隔离

1. 创建 Profile 修订时保存新业务版本。未点选升级的保留成员沿用旧版精确引用。删除一项无需为所有成员创建新规则。
2. F5 评测使用独立 Draft Project。Tech 部署时复核候选和签批版本，对同一候选执行 `PATCH /projects/{id}`，回读 live 和规则绑定。旧项目保留。Workspace 不替网关自动切流。
3. NeMo 单条规则以 Policy 表示，发布前保留平台要求的原生检查。组合以 Guardrail 表示，核对 draftRevision 后 publish，并对固定版本 release，等待 ready。

### 删除与回收站

只对受管资源执行恢复或清理。恢复生成新草稿，清空要检查创建凭据、引用和平台状态。外部内置资源不允许按本地备份清理。F5 的 Live 项目不会按可清理 Draft 处理。删除后保留审计和防止重复导入所需的标识。

*源码定位　nmgr-f5.ts、nmgr-f5-import.ts、nmgr-trash.ts、nmgr-trash-f5.ts、nmgr-trash-nemo.ts 及 nmgr.ts 的 profileBindings、cleanupAfterRelease。*

## 部署配置与联调检查清单

> 本轮服务全部在本地隔离启动。内网 Chart、证书、身份映射、真实回调网络与清理权限仍需平台方确认。生产环境建议关闭模拟切换并独立配置生产连接。

### 首次配置

| 配置 | 使用场景与约束 |
| --- | --- |
| `MARKETPLACE_EVALUATION_MOCK_AVAILABLE` | 为 true 时开放模式切换。标准 UAT 示例包含该设置，自维护 Chart 缺失时单换镜像无法开启 |
| `MARKETPLACE_EVALUATION_URL` | Real 模式使用。可按对方要求另配项目范围与出站认证。连接不通会返回错误，无静默模拟回退 |
| `MARKETPLACE_EVALUATION_SCAN_TOKEN` | Real 回调专用，至少 24 个字符，与出站 Token 不同。由服务端与 Runner 使用，不放在浏览器或报告里 |
| `MARKETPLACE_NEMO_DRAFT_SCAN_PATH` | Real NeMo 草稿扫描路径。确认能够按 Policy 修订或 Guardrail 草稿修订定位 |
| `F5_PROJECT_RULE_SELECTION_URL` | 使用 F5 包内单选时，按适配器要求配置并验证与 F5 来源一致 |

模式存于连接目录。切换前读取 `GET /api/nmgr/connection`，由有写权限的 Tech 同源 PUT `evaluationMode` 和 `connectionRevision`。进行中的任务或陈旧修订可能返回 409。连接目录使用临时卷时，Pod 重建会丢失选择。跨重启保留需持久卷。

### 内网验收顺序

1. 校验映射账号。原作者提交，Tech 配置和部署，另一位有权限的审批人通过或退回。在途任务和只读账号都不能擅自改模式。
2. 先跑四条合成样本，逐项对照会话、样本 ID、版本、方向、回执和报告。再做重复回调、数据集写权限不足、报告缺页与连接中断测试。
3. 使用两个测试 Profile 引用同包中不同规则，验证各自修改后另一方无变化。核对 Live 写权限、旧项目回退、实际业务路由和禁删条件。
4. 保存脱敏后的请求 ID、业务版本、平台版本和回读结果。正式验收仅采用本环境实际运行的证据。

*核对依据　仓库 docs/evaluation-workspace-p0.zh-CN.md、docs/uat/2026-12-25-f5-uat-api-evidence.zh-CN.md、docs/uat/evaluation-mock.zh-CN.md。*
