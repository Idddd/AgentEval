# AI Marketplace deployment — v0.3.5

Image: `ghcr.io/idddd/tali-ui-demo:0.3.5` (Linux amd64).
Chart: `oci://ghcr.io/idddd/charts/tali-ui-demo`, version `0.3.5`.

Version 0.3.5 imports individual F5 default Guardrails from vendor packages. Profile details resolve names and version labels. The Configured badge distinguishes enabled rules from confirmed deployment.

Version 0.3.4 adds independent F5 Guardrail selection per Profile, incremental project updates, isolated revision evaluation and role-specific task lists. See [F5 configuration](f5-catalog-import.md) before enabling writes.

Version 0.3.3 completes the V3 Profile Evaluation lifecycle for NeMo and F5 Profiles, including Draft/Request Evaluation, persisted reports, gated sign-off, and the Tech Profile Evaluation workspace. It also unifies the Guardrail Evaluation list with Profile Evaluation, removes the stray Tech Profile Deployment menu, tidies backend diagnostics, and uses past-tense result labels (`Passed`, `Blocked`, `Modified`).

Version 0.2.37 adds live NeMo Dashboard metrics, Profile protection mode approvals and Runner confirmation. V3 connection dropdowns now expand on demand.

Version 0.2.36 lets clients omit draft.id when creating a Guardrail or Profile through the V3 resource API. Swagger documents automatic assignment, validation and retry behavior.

Version 0.2.35 lets Tech users choose a configuration from the connected Evaluate project and follow its run and report on the selected Guardrail version.

Version 0.2.34 adds labeled mock reports when no Evaluate URL is configured. Shared V3 defaults to skipping certificate verification for its configured NeMo, F5 and Evaluate APIs. Each service can opt into verification.

Version 0.2.33 adds direct HTTPS Evaluate setup in the shared V3 connection page, record-level concurrency checks, business version lists and reverse Profile references. Open Swagger at `/api/docs` or download `openapi.json` from the release. Schemas describe each field and its UI use.

Version 0.2.32 uses the published version tag in the Helm chart and offline bundle.
The UAT example inherits the chart's image repository. If the cluster uses a
mirror, upload the matching version and set the repository and pull Secret in
the environment's deployment values.

Version 0.2.31 improves Evaluate connection diagnostics and adds encrypted JSON
backup and restore for saved V3 Demo connection settings. Strict V3 supports
configuring exact external frontend origins for authenticated resource API
requests. Deployment templates leave service addresses blank for manual
configuration. No database migration is required.

V3 now needs only a NeMo API URL, business API token and full PostgreSQL/MariaDB URL. The default demo keeps role switching, with no extra SSO/account map. The same V3 connection page supports masked manual fallbacks, optional TLS/CA/workspace/F5 settings and encrypted shared server storage. Failed saves retain the last valid connection. Mock remains independent of real dependencies.

| Entry | Behavior |
| --- | --- |
| `/v2/guardrails` | Browser-only Mock with saved demonstration data |
| `/v2-mock/guardrails` | Compatible Mock alias |
| `/v3/guardrails` | Real integration and inline connection setup/fallback |
| `/v1/` | Existing Profiles / Guardrails UI |

## Start or upgrade

```sh
docker pull ghcr.io/idddd/tali-ui-demo:0.3.5
docker run -d --name ai-marketplace -p 18082:8080 \
  -v marketplace-connections:/var/lib/marketplace/connection \
  -e MARKETPLACE_CONNECTION_DIR=/var/lib/marketplace/connection \
  -e MARKETPLACE_CONNECTION_PERSISTENT=true \
ghcr.io/idddd/tali-ui-demo:0.3.5
```

Open `/v3/guardrails` to configure connections, or `/v2/guardrails` for Mock.

```sh
helm upgrade --install tali-ui-demo oci://ghcr.io/idddd/charts/tali-ui-demo \
  --version 0.3.5 --namespace YOUR_NAMESPACE -f values.uat.yaml
```

Keep the existing release name, namespace, registry, Istio and resource settings. Preserve `workspaceId` and NeMo URL to retain the same workspace. The new chart defaults read token/DB URL from existing Secret `tali`, keys `tali-guard-bootstrap-user-ini` and `tali-guard-postgresql-init`. Override Secret references only when names differ. Credentials belong in Secrets. For independent evaluation, fill in the actual service address in a deployment values file outside the source repository using the [Evaluate values template](../deploy/values.evaluation.example.yaml).

## Internal Helm delta

Follow the complete [internal upgrade instructions](../deploy/v2/UAT-token-config.md). For a separately maintained internal chart, updating the image tag alone is insufficient:

- Merge new env mappings and a writable `connection-settings` mount for encrypted shared settings. The new chart supplies these automatically.
- Use `/api/health` for startup/readiness/liveness; real diagnostics `/api/nmgr/ready` do not gate Mock.
- Use optional integration Secret/ConfigMap references; remove old template requirements for account mapping or missing real connections.
- Default `emptyDir` keeps manual settings across browser sessions and in-Pod container restarts. Optional `marketplace.connectionStorage.existingClaim` retains them across Pod replacement. Keep data and key together and preserve compatible file ownership. Default single-replica deployment is retained.

No extra account ConfigMap, `dataMode`, `v2Live`, `crudOnly` or local actor setup is required for default V3. If an internal gateway rewrites the request host to a Service name, V3 Demo can use the browser origin when the browser marks the request same-origin. For an explicit pin, set `marketplace.publicOrigin` to the exact browser-facing Marketplace origin without a path or trailing slash. Strict V3 cross-site resource requests use the separately configured browser origin allowlist. Serve the page and `/api` from that same browser-facing address. Explicit `demoRoles: false` retains strict identity mode and ignores stored demo overrides.

## Credentials, diagnostics and persistence

Saved settings take precedence over deployment settings until Use deployment settings clears them. Secret/YAML are not overwritten. After rotating a deployment Secret, restart as usual and clear old manual overrides if those were saved. Changing a NeMo/F5 address requires a fresh token, so existing credentials are never forwarded to a new destination.

Stored plaintext is not returned to clients or logged; all inputs are masked by default. Shared V3 defaults to skipping certificate verification for the configured NeMo, F5 and Evaluate APIs. Enable verification per API on the connection page or set the corresponding Helm option (`marketplace.nemoTls`, `marketplace.f5Tls`, `marketplace.evaluationTls`) to `verify`. Database TLS uses its own settings. Every visitor can configure and switch roles in this user-requested demo mode. Browser Mock data and shared server connection settings have separate storage lifecycles.

Version 0.2.28 adds 36 independent resource operations under `/api/nmgr/v1`, preserving the existing workspace/commands APIs and NeMo/F5 workflows. Swagger describes 48 operations and 44 schemas, with request/operation IDs in structured logs. V3 navigation stays in V3; Guardrail creation opens a drawer in both V2 and V3. NeMo custom policies validate executable JSON and offer a gray sample inserted with Tab. See [resource API guide](resource-api.md). Independent URL/Token/database probes remain available. The external UI can use the same `/api/nmgr/*` contract through a same-origin gateway. Forward `/api` unchanged, including `/api/docs/*` for bundled offline Swagger assets; no CORS or new required connection values are needed. See [API inventory and frontend integration](integration-api.md). Swagger is `/api/docs`, the machine-readable contract is `/api/openapi.json`, and the API list is `/api/endpoints`.

V3 failures include component, code, setting names and Reference matching `X-Request-ID` and structured logs. See [connection behavior and persistence](uat/2026-10-29-v3-three-input-fallback.md). UI health does not certify backend permissions, models, Runner capacity or real publishing; target OCP acceptance remains environment-specific.

## Internal registry and offline artifacts

```sh
docker pull ghcr.io/idddd/tali-ui-demo:0.3.5
docker tag ghcr.io/idddd/tali-ui-demo:0.3.5 INTERNAL_REGISTRY/tali-ui:0.3.5
docker push INTERNAL_REGISTRY/tali-ui:0.3.5
```

The published image embeds its matching chart and sanitized source archive:

- `/opt/tali/helm/tali-UI-demo.tgz`
- `/opt/tali/source/project-source.zip`
- `/opt/tali/source/project-source.zip.sha256`
- `/opt/marketplace/check-nemo.mjs`

```sh
container=$(docker create ghcr.io/idddd/tali-ui-demo:0.3.5)
docker cp "$container:/opt/tali/helm/tali-UI-demo.tgz" ./tali-ui-demo-0.3.5.tgz
docker cp "$container:/opt/tali/source/project-source.zip" ./project-source.zip
docker cp "$container:/opt/tali/source/project-source.zip.sha256" ./project-source.zip.sha256
docker rm "$container"
sha256sum -c project-source.zip.sha256
```

Source excludes real credentials, local environment files, databases, logs, dependencies and generated output. Public localhost TLS fixtures are test-only. The release workflow verifies startup, embedded source/chart integrity, Helm templates and 16 synthetic dependency failures before publishing the OCI chart. Release assets include checksums; validate offline archives before importing.

See [v0.3.5 verification](uat/v0.3.5-release-validation.md) and [F5 deployment and troubleshooting](uat/2026-11-05-f5-integration.md).

## Independent evaluation

To connect Guardrail Evaluation to a separate backend, see [Independent Guardrail evaluation](marketplace-guardrail-evaluation.md).
