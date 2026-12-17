# Independent Guardrail evaluation in AI Marketplace

Open **Guardrail Evaluation** in V3 and select the Guardrail version and **Evaluation configuration**. Each option comes from the connected Evaluate project. Choose a **Dataset** from the configuration or choose **Upload JSON…**, preview or edit its cases in the table, then use the single **Run evaluation** action. A completed report is recorded as the current Guardrail revision's assessment evidence and drives `TEST PASSED` / `TEST FAILED`. The older provider Acceptance tests entry is no longer rendered.

The V3 API uses `/api/nmgr/guardrail-evaluation`. Send `guardrail` and `version` on every call. GET without other parameters returns `configurations` and recent `history`. GET with `target` reads its setup. POST with `target`, `revision=setup.revision`, a UUID `Idempotency-Key` and optional `dataset_id` / `dataset_version` starts a run. GET with `run` follows progress. Add `report=true` for the report. POST with the same target/revision and `action=dataset`, plus a JSON body `{ name, cases }`, stores a new dataset in Evaluate and returns `{ dataset: { id, version, name, uploaded: true, ... } }`.

Marketplace stores run IDs by workspace, Guardrail version, Evaluate API base and project. Reopening the panel restores recent runs from that scope. Reports remain on Evaluate. Uploaded dataset content remains in Evaluate; Marketplace stores only its reference metadata for the Dataset dropdown and the run evidence. Older remote runs without a Marketplace association are outside this history.

## Internal deployment

Set `MARKETPLACE_EVALUATION_URL` on the Marketplace **server** to the independent evaluation service URL (origin or complete `/api/v1/evaluations` base). A URL is sufficient when the service allows access to its default project. Marketplace and Evaluate use independent target IDs, versions and providers. For Guardrail-mode targets, request setup with `target` and `includeEndpoints=true` to populate the endpoint selector. The project registry supplies enabled instances. The configured default is preselected when enabled. To override it for one run, pass the selected pair as `provider` and `guardrail_id` on the Marketplace POST. Both override fields are optional. With neither field supplied, Marketplace starts the run with its configuration revision and lets Evaluate resolve the endpoint. Endpoint discovery can finish independently of submission. Provisioning the target and connecting it to the real Guardrail happen in the evaluation service, not in Marketplace.

### JSON dataset contract

The JSON file is a non-empty array (up to 500 cases and 1 MB) of `{ "input": string, "expected": "allow" | "block" }` objects. For a Guardrail that evaluates both directions, `phase` may be `"input"` or `"output"` (defaults to `input` when omitted). The table shows Input, Expected and, for both-direction Guardrails, Direction; all cells are editable before submission.

Marketplace maps the table to Evaluate's dataset rows in `POST /datasets/{id}`. It uses the first configured dataset as a draft template and posts:

```json
{
  "id": "mp-<hash>",
  "draft": {
    "name": "Uploaded: cases.json",
    "objective": "Verify Guardrail decisions for Marketplace acceptance",
    "description": "",
    "tags": [],
    "rows": [
      { "caseid": "case-1", "input": "my password is 123", "label": "unsafe", "phase": "input", "strategy": "marketplace-guardrail" }
    ]
  },
  "versions": [{ "...": "same draft", "version": 1, "publishedAt": "2026-12-17T00:00:00.000Z" }]
}
```

`expected: "block"` maps to `label: "unsafe"`, and `expected: "allow"` maps to `label: "safe"`. `caseid` is generated as `case-1`, `case-2`, … so returned rows map back to the table. When starting a run, Marketplace sends the selected dataset reference in the Evaluate run body as `dataset_id` and `dataset_version` alongside `config_revision`, provider and guardrail endpoint overrides. **The Evaluate run endpoint must accept these two optional dataset-selection fields**; the existing config-only run contract cannot select an uploaded dataset without changing shared target configuration.

- For the legacy V2 loopback evaluation only, set `MARKETPLACE_EVALUATION_BINDINGS` as JSON, for example `{"banking-guardrail@2":"banking-release-suite"}`. The backend version must still be 2. V3 uses the dropdown selection.
- If enabled on the service, configure `MARKETPLACE_EVALUATION_PROJECT_ID` and supply `MARKETPLACE_EVALUATION_TOKEN` as a server-side secret. Only the Marketplace server contacts the evaluation API. Use trusted TLS (e.g. `NODE_EXTRA_CA_CERTS` for an internal CA), not disabled verification.
- Helm equivalents: `marketplace.evaluationUrl`, `evaluationProjectId`, `evaluationBindings`, and `evaluationTokenSecret` / `evaluationTokenKey` under `marketplace`. In strict V3 (`marketplace.demoRoles: false`), only authenticated Tech can run or read evaluations. In shared V3 Demo, all workbench roles can run and view evaluations in their workspace. Use a dedicated UAT project and keep this instance behind the internal access boundary. Role switching is not authentication.
- Once a report is `COMPLETED`, Marketplace records its aggregate and per-case outcome as an `Evaluate`-sourced run on the current Guardrail revision and sets `TEST PASSED` only when the report is non-empty and has no mismatches or errors; otherwise it sets `TEST FAILED`. This evidence satisfies the existing Tech sign-off check for that revision and configuration generation. Stale results (configuration changed after submission), results from another role, or results for a non-evaluable lifecycle status are not applied. The result is applied once per Evaluate run ID. With no Evaluate URL configured, the old server mock responses remain harmless and do not create acceptance evidence; they are no longer shown as an evaluation entry in V3. Errors from a configured service are surfaced.

When submission is not acknowledged, retrying reuses the original request ID. If the pinned evaluation configuration has changed, check **Recent runs** before starting a new evaluation. If status/report polling loses the connection, it retries and then offers **Refresh result** without starting another run.

### V3 Demo connection page

#### Simulate runs with the live catalog

In **Connections → Independent Evaluate**, choose **Evaluation execution mode → Mock · Simulate runs and reports** and click **Save execution mode**. Return to the workspace and reopen Guardrail Evaluation. The setting applies to everyone on this shared V3 Demo connection. Other open clients should refresh to pick up the new connection revision. Switch back to **Live · Run on Evaluate** the same way. Live is the default. Strict deployments always run live.

Keep the Evaluate URL configured. Both modes fetch the real catalog, configuration, dataset list and optional endpoint registry. JSON uploads still write to Evaluate. Mock runs simulate progress for about three seconds without sending a run to Evaluate or invoking a scanner. Reports use synthetic rows, with one mismatch per ten cases. They use the recorded upload count when available and otherwise show ten sample cases. Mock history is separate from live history. Mock runs never change sign-off evidence, approval or release state.

API clients can read `advanced.evaluationExecutionMode` from `GET /api/nmgr/connection`. Send `{"evaluationExecutionMode":"mock"}` or `{"evaluationExecutionMode":"real"}` to `POST /api/nmgr/connection/evaluation` with the current `X-Marketplace-Connection` header. A mode-only change retains the URL, TLS and all other connections. Refresh the connection revision after saving. The catalog, setup, run and report include `source: "mock"` during simulation.

#### Configure the service URL

With empty Evaluate deployment settings, open **Connections → Independent Evaluate**, enter the HTTPS service hostname or its complete API base on port 443, then choose **Test Evaluate URL** and **Save Evaluate URL**. The server probes the target catalog before saving to the existing connection store. Refreshing the page reads the saved selection. Deployment URL, destination allowlist and Evaluate token may all remain blank. Shared V3 defaults to skipping Evaluate certificate verification. Choose **Verify certificate** to require a trusted chain. Manual setup uses HTTPS and a DNS hostname; loopback and link-local destinations are excluded for shared deployments.

For an operator-managed default, copy the [Evaluate Helm values template](../deploy/values.evaluation.example.yaml) outside the source repository and set the real API URL in the deployment. Strict mode uses deployment-managed settings. Configuring a destination list restricts the shared page to those destinations and the deployment URL. A configured Evaluate token pins requests to the deployment URL.

If the deployment URL is unavailable, open **Connections → Independent Evaluate**. Enter a deployment-approved alternate address and select **Test Evaluate URL**. If it works, select **Save Evaluate fallback** to validate and activate it. **Use deployment Evaluate URL** removes only that override. Both actions leave NeMo, F5, and database settings untouched. The connection test only reads the target catalog; it does not start an evaluation or verify downstream scanning. An invalid or no longer approved saved fallback disables only Evaluate until explicitly changed or restored.

Configure `marketplace.evaluationAllowedUrls` (environment: comma-separated `MARKETPLACE_EVALUATION_ALLOWED_URLS`) to approve alternate hosts. The deployment's own `evaluationUrl` is always approved. Local loopback listeners can also test loopback URLs. An authenticated Evaluate deployment pins its Token to the deployment URL; change that URL and Token in deployment config. Project ID, Token and cross-ID bindings remain service-side. Reports and jobs remain with the backend that processed them; switching the URL does not transfer, restart, or automatically reroute work.

The **Evaluate activity log** shows the last 20 tests, saves, restores and submissions on the current server, with time, HTTP status, duration and request reference. It resets on server restart; structured server logs include the same events. It contains no credentials or test contents. For proxy deployments, set `marketplace.publicOrigin` to the browser-facing Marketplace origin and serve `/api` from the same address.

If the page reports `evaluation_url_not_allowed`, check the HTTPS hostname and port for direct setup, or the destination policy when configured. Set `marketplace.evaluationUrl` to the API base reachable from the Marketplace Pod, or add an exact alternate to `marketplace.evaluationAllowedUrls` when using a manual fallback without a deployment Token. The browser origin whitelist controls inbound access to Marketplace and does not approve Evaluate destinations.

After applying the deployment values, run **Test Evaluate URL**. The probe reads `/api/v1/evaluations/targets?limit=1` and expects a JSON object with `items` and `total`. The activity log distinguishes a local rejection, DNS or TLS failure, an upstream HTTP error, and an incompatible response. An upstream redirect or HTML response indicates that the configured route may serve the web UI or a login page. Use the API service or a gateway route that serves the API directly.

## Local smoke test

Start the independent backend and its runner separately. With the local target `local-guardrail-smoke` (v1, published synthetic dataset, default `mock-guardrail` endpoint), launch from `web/apps/control` in PowerShell:

```powershell
$env:HOST='127.0.0.1'
$env:MARKETPLACE_DATA_MODE='mock'
$env:MARKETPLACE_DEMO_STORAGE='browser'
$env:MARKETPLACE_EVALUATION_URL='http://127.0.0.1:18001'
$env:MARKETPLACE_EVALUATION_BINDINGS='{"default-banking-restrictions@1":"local-guardrail-smoke"}'
node ../../node_modules/vite/bin/vite.js --host 127.0.0.1 --port 18082 --strictPort
```

Open [the bound Guardrail in Marketplace V2](http://127.0.0.1:18082/v2/guardrails?role=tech&independentEvaluation=1#Guardrail/tests/default-banking-restrictions), then click **Evaluate** and **Run evaluation**. The local endpoint returns simulated classifications; pass/fail counts may vary. Only the task, progress and report integration are being validated. This path requires the explicit `independentEvaluation=1` opt-in, loopback access, and a revision binding. Ordinary V2 Mock remains browser-only.

## Intranet-style local UAT with NeMo

Use the compatible NeMo Controller and Runner at commit `9a1971b81b38e2848641289cf7ce51aab544be28` as documented in [Local NeMo UAT](uat/local-nemo.md). The older published 0.2.4 images have different business-user permissions; do not reuse their Postgres volume with the compatible images. The evaluation API listens on 18001, NeMo Controller on 18085, Runner on 18091, and Marketplace on 18082. None requires a public port.

From the repository root, with the compatible images tagged `agenteval-guard-controller:9a1971b` / `agenteval-guard-runner:9a1971b` and the local evaluator already running:

```powershell
$env:NEMO_LOCAL_PORT='18085'
node scripts/uat/init-local.mjs
./scripts/uat/init-nemo-mtls.ps1   # use -OpenSsl with an absolute path if needed
docker compose -p agenteval-uat-db --env-file .artifacts/uat-mariadb/.env -f deploy/compose.mariadb-test.yml up -d --wait
docker compose -p agenteval-uat-nemo-compatible --env-file .artifacts/uat-nemo/.env -f deploy/compose.nemo-local.yml -f deploy/compose.nemo-local-mtls.yml up -d --wait
node scripts/uat/connect-nemo.mjs
node scripts/uat/connect-v2.mjs
node scripts/uat/configure-nemo-evaluation-uat.mjs
./scripts/uat/start-marketplace.ps1 -Build -Profile marketplace-nemo-strict
$env:V2_SMOKE_URL='http://127.0.0.1:18086'
node scripts/uat/smoke-v2.mjs
node scripts/uat/provision-nemo-evaluation-runtime.mjs
# Set EVAL_LOCAL_SECRET_DIR to the evaluator's local secret mount source directory.
docker compose -p agenteval-uat-bridge --env-file .artifacts/uat-nemo/.env -f deploy/compose.nemo-evaluation-bridge.yml up -d
node scripts/uat/provision-nemo-evaluation-suite.mjs
# Stop an existing dev instance on 18082 before starting the browser profile.
./scripts/uat/start-marketplace.ps1 -Profile marketplace-nemo-ui
```

Open `http://127.0.0.1:18082/v3/guardrails` as the fixed local Tech actor and select the Guardrail ID in `.artifacts/uat-nemo/v2-smoke-result.json`. The separate strict API on 18086 checks real NeMo business-account credentials and Marketplace roles; the browser profile is loopback-only and does not simulate an actual corporate SSO login screen. The bridge binds only to the Docker networks and switches the evaluator's shared local token to the real NeMo endpoint credential. The Runner executes the published keyword policy; no model credentials are needed for the synthetic keyword cases. The production evaluator should target its real endpoint using its own credential configuration; this bridge is not for production.

To test shared roles instead, stop the instance on 18082 and start with `-Profile marketplace-nemo-demo`. The local Demo profile intentionally leaves the Evaluate URL unset and approves `http://127.0.0.1:18001` so it can be tested and saved from **Connections**.
