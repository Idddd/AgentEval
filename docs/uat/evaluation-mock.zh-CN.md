# UAT 在 Connections 切换真实与内置评测

**Mock 只模拟 Evaluation 报告。Workspace 仍写入数据库，F5 和 NeMo 仍会创建或更新真实资源。** 该模式用于在 UAT 验证工作流。它不会调用评测服务、执行逐条扫描或写入扫描回执。模拟通过和各项指标不代表规则效果。请使用独立的 UAT 测试范围、唯一名称和合成输入。发布、删除及清理均按真实变更处理。

## 在页面切换

标准 UAT 发布包默认开放切换。有写权限的 IT Admin（Tech）进入 **V3 → Connections → Evaluation mode**，选择 **Mock Evaluation** 或 **Real Evaluation**，点击 **Save evaluation mode**。操作对整个 Workspace 生效，只保存评测模式，不提交其他连接修改。切换前等在途评测和发布完成。日常切换无需重启。

首次未保存模式时默认使用 **Real Evaluation**。真实评测服务不可用时，Workspace 会报告错误。联调期间可明确切到 **Mock Evaluation**，无需额外容器、监听端口、回调密钥或 URL。F5、NeMo 继续使用已配置的连接。

## 首次部署

发布包的 `values.uat.yaml` 已包含切换权限，来源为 [标准 UAT 配置](../../deploy/values.uat.example.yaml)。无需额外的 Mock 配置文件。通用 Chart 默认关闭此权限，生产环境保留该默认值。

- 使用与 Chart 匹配的新版镜像。如果内网使用自维护的旧 values，请将新版 UAT 的 `marketplace.evaluationMockAvailable: true` 合入现有配置一次。仅替换镜像不会更新 Helm 配置。
- 保留现有 `marketplace.dataMode: live`、`demoRoles: false`、浏览器访问的 `publicOrigin`、账号权限、数据库、证书和供应商连接。真实 Evaluation 地址、项目、出站凭据和扫描回调凭据仅供真实模式使用，无需为内置评测填写。
- 保持单副本。模式保存在连接目录的 `evaluation-mode` 文件，与服务凭据分开。若需跨 Pod 重建保留选择，配置 `marketplace.connectionStorage.existingClaim` 为本 Workspace 专用的可写 PVC。默认 `emptyDir` 在 Pod 重建后丢失选择，下次启动回到 Real。
- 首次升级会重建 Pod。待在途操作完成后，在仓库根目录执行以下 Bash 命令。`BASE` 指向完整 UAT 配置，勿复用历史 Helm 覆盖项。执行前确认集群、命名空间和发行名称。OpenShift 可用 `oc` 代替 `kubectl`。

```bash
NS='your-uat-namespace'
RELEASE='your-workspace-release'
CHART='deploy/helm/tali-ui-demo'
BASE='/secure/your-current-uat-values.yaml'
kubectl config current-context
helm status "$RELEASE" -n "$NS"
helm template "$RELEASE" "$CHART" -n "$NS" -f "$BASE" >/dev/null
helm upgrade "$RELEASE" "$CHART" -n "$NS" -f "$BASE" --wait --timeout 5m
kubectl -n "$NS" get pods -l "app.kubernetes.io/instance=$RELEASE"
```

## UAT 验证步骤

1. IT Admin 在 **Connections → Evaluation mode** 选择 **Mock Evaluation**，点 **Save evaluation mode**。刷新确认选择保留，核对 F5 和 NeMo 地址仍为真实 UAT 地址。若标识或环境不符，停止操作。正式权限使用 `demoRoles: false`，无需开启演示角色。
2. User 创建唯一命名的 Guardrail。Tech 在 **Guardrails → Tech tasks** 点 **View**，在详情点 **Configure**，在抽屉选择 **Both** 和 **Regex**。在 Regex pattern 原样粘贴 `\bSECRET\b`，不要加引号或斜杠。点 **Save configuration**。同一配置用于可用的候选，配置时无需重选 Provider。评测会创建真实的候选资源，例如 F5 的 `draft` Project。
3. Tech 点 **Evaluate**，无需选择、下载或上传数据集。系统按方向生成模拟报告，单向 2 条、双向 4 条，所有模拟结果均为通过。若某个平台的草稿创建或配置校验失败，该平台会单独报错，其他平台可继续。
4. Tech 点 **View results** 核对报告上的 **Mock Evaluation** 标记。User 点 **Review results**，选定同一修订下的一家 Provider 并申请签批。独立审批人在 **Review for sign-off** 查看选中的报告并批准或填写驳回原因。Tech 在获准的测试范围点 **View → Deploy**。若旧记录的评测凭据已失效，按提示重新评测和签批。
5. 用已部署的同供应商 Guardrail 建立 Profile，按相同数据集评测。Profile 必须全部匹配才能申请签批。F5 Profile 获批并执行部署后，核对同一候选 Project ID 变为 `live`、Workspace 显示 `Deployed`。新修订评测期间原版本应保持不变。该检查不证明生产流量已经切换。

**NeMo 的原生发布检查仍然生效。** 模拟评测不需要 NeMo 草稿扫描适配器，也不会调用已配置的适配器。若选择 NeMo，部署 Policy 时 Controller 要求当前修订通过原生测试。关键词规则使用配置中的关键词作为验收示例，正则规则使用 `Internal SECRET notice` 作为内置拦截示例。若正则不匹配，模拟报告仍通过，但原生检查可能拒绝部署。测试其他正则的真实效果时，请切换 Real Evaluation 并提供匹配样本。

## 切回真实 Evaluation

等待评测和发布完成，确认真实 Evaluation 地址、出站权限、项目、绑定和回调 Secret。IT Admin 在 **Connections → Evaluation mode** 选择 **Real Evaluation**，点击 **Save evaluation mode**。刷新确认选择保留，重新用真实服务评测并核对结果。切换不会撤销已写入的 F5、NeMo 或 Workspace 变更。Mock 报告不能替代切回后的真实评测证据。

如需关闭整个部署的切换能力，先保存 Real Evaluation，再将 UAT 配置中的开关设为 `false` 并升级。确认页面不再提供 Mock 选项。

```bash
helm upgrade "$RELEASE" "$CHART" -n "$NS" -f "$BASE" \
  --set marketplace.evaluationMockAvailable=false --wait --timeout 5m
```

真实 Evaluation 支持上传、发布和回调后，可在双向规则的 **Dataset → Upload JSON…** 使用[扩展 12 条样本](regex-secret-extended.json)。原样保留正则 `\bSECRET\b`。每个方向预期拦截 3 条、放行 3 条，包含方括号和单词边界测试。该文件仅用于真实服务的自定义数据集入口。

**验证范围**　开发阶段在本地检查了 Helm 渲染和启动脚本，未访问 UAT，也未执行上述集群变更或真实供应商验证。
