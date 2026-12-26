# V3 connection Secret diagnostics

Open **Connections** or `/v3/guardrails#connection`. The configuration screen shows the values the server received. `GET /api/nmgr/connection` includes an optional `values` map. Swagger documents the same response.

When `evaluationModeOnly` is true the screen hides connection editors. If `evaluationMockAvailable` is true, select **Real Evaluation** or **Mock Evaluation** and choose **Save evaluation mode**. The same-origin `PUT /api/nmgr/connection` request sends only `evaluationMode` and the latest `connectionRevision`. This changes Evaluation for the whole workspace. Strict mode limits this action to IT Admins with write access.

**Mock Evaluation** uses built-in datasets. F5, NeMo and database operations still take effect. A missing Evaluation URL is expected in this mode. The runtime returns `evaluationMock: true` and `independentEvaluation: true` and the workspace omits `upstreams.evaluation`. Hide the real URL, TLS settings, connectivity test and activity log. Switching back to **Real Evaluation** restores the saved settings. Real service errors never activate Mock automatically.

- `missing`: the environment variable was not supplied. Check the deployment's Secret name/key and environment mapping. The service does not query the Kubernetes API and cannot determine why an injection is missing.
- `empty`: a variable/file was received but contains no usable value.
- `unreadable`: the configured file could not be read; `ENOENT` means missing, `EACCES`/`EPERM` means access denied.
- `invalid`: the value was read but has an incompatible format, such as a Bearer prefix, JSON instead of a plain token, or an invalid API URL.
- `loaded`: read successfully; authentication and permissions still require the existing Test buttons.

Each field shows the effective source and safe preview. When saved settings override deployment settings, both are shown. Use deployment settings removes the existing shared manual overrides; refresh alone does not change configuration. Secret environment injections require a Pod restart after a Secret change; refresh reads the current process environment and re-reads mounted token files.

Tokens at least 12 characters long reveal only their last four characters and length. Short or invalid tokens and all passwords are masked. Database URLs hide credentials and query values. Previews are not copied into editable fields or submitted as credentials. Responses use `Cache-Control: no-store`. Strict deployments with mode switching enabled check the authenticated user's permissions through NeMo when reading connection status. This permission check does not run a scan.
