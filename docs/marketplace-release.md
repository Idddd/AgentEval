# AI Marketplace deployment

Use the numeric version of the selected release for both the image and the Helm chart. Set `VERSION` in your shell without the leading `v`. Use the verification notes included with that release for changes and test results.

V3 needs only a NeMo API URL, business API token and full PostgreSQL/MariaDB URL. The default demo keeps role switching, with no extra SSO/account map. The same V3 connection page supports masked manual fallbacks, optional TLS/CA/workspace/F5 settings and encrypted shared server storage. Failed saves retain the last valid connection. Mock remains independent of real dependencies.

| Entry | Behavior |
| --- | --- |
| `/v2/guardrails` | Browser-only Mock with saved demonstration data |
| `/v2-mock/guardrails` | Compatible Mock alias |
| `/v3/guardrails` | Real integration and inline connection setup/fallback |
| `/v1/` | Legacy entry routed to the V2 Mock workspace |

V3 has an independent Evaluation setting. In Connections, an authorized Tech can switch between Real and built-in Mock when the deployment enables `marketplace.evaluationMockAvailable`. The base chart disables switching. The UAT example enables it and initially uses Real. Mock simulates the report only. Provider drafts, deployments, cleanup and database writes still use the configured services.

## Start or upgrade

```sh
: "${VERSION:?Set VERSION to the release number without the leading v}"
docker pull ghcr.io/idddd/tali-ui-demo:${VERSION}
docker run -d --name ai-marketplace -p 18082:8080 \
  -v marketplace-connections:/var/lib/marketplace/connection \
  -e MARKETPLACE_CONNECTION_DIR=/var/lib/marketplace/connection \
  -e MARKETPLACE_CONNECTION_PERSISTENT=true \
ghcr.io/idddd/tali-ui-demo:${VERSION}
```

Open `/v3/guardrails` to configure connections, or `/v2/guardrails` for Mock.

```sh
: "${VERSION:?Set VERSION to the release number without the leading v}"
helm upgrade --install tali-ui-demo oci://ghcr.io/idddd/charts/tali-ui-demo \
  --version ${VERSION} --namespace YOUR_NAMESPACE -f values.uat.yaml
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

The [resource API](resource-api.md) is available under `/api/nmgr/v1`. Forward `/api` unchanged through the same-origin gateway, including `/api/docs/*` for bundled Swagger assets. See [API inventory and frontend integration](integration-api.md), `/api/docs`, `/api/openapi.json` and `/api/endpoints`.

V3 failures include component, code, setting names and Reference matching `X-Request-ID` and structured logs. UI health does not certify backend permissions, models, Runner capacity or real publishing; target OCP acceptance remains environment-specific.

## Internal registry and offline artifacts

```sh
: "${VERSION:?Set VERSION to the release number without the leading v}"
docker pull ghcr.io/idddd/tali-ui-demo:${VERSION}
docker tag ghcr.io/idddd/tali-ui-demo:${VERSION} INTERNAL_REGISTRY/tali-ui:${VERSION}
docker push INTERNAL_REGISTRY/tali-ui:${VERSION}
```

The published image embeds its matching chart and sanitized source archive:

- `/opt/tali/helm/tali-UI-demo.tgz`
- `/opt/tali/source/project-source.zip`
- `/opt/tali/source/project-source.zip.sha256`
- `/opt/marketplace/check-nemo.mjs`

```sh
: "${VERSION:?Set VERSION to the release number without the leading v}"
container=$(docker create ghcr.io/idddd/tali-ui-demo:${VERSION})
docker cp "$container:/opt/tali/helm/tali-UI-demo.tgz" ./tali-ui-demo-${VERSION}.tgz
docker cp "$container:/opt/tali/source/project-source.zip" ./project-source.zip
docker cp "$container:/opt/tali/source/project-source.zip.sha256" ./project-source.zip.sha256
docker rm "$container"
sha256sum -c project-source.zip.sha256
```

For an offline installation, verify `SHA256SUMS` in the unpacked bundle before running `docker load -i marketplace-v3.tar`. Use its `helm/` directory and the matching `values.uat.yaml`.

Source excludes real credentials, local environment files, databases, logs, dependencies and generated output. Public localhost TLS fixtures are test-only. The release workflow verifies startup, embedded source/chart integrity, Helm templates and 16 synthetic dependency failures before publishing the OCI chart. Release assets include checksums; validate offline archives before importing.

See `release-validation.md` in the release bundle for the verification results.

## Independent evaluation

To connect Guardrail Evaluation to a separate backend, see [Independent Guardrail evaluation](marketplace-guardrail-evaluation.md).
