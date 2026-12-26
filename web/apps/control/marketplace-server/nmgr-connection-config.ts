import { z } from "zod";
import { DeploymentError } from "./diagnostics";
import { createSecureContext } from "node:tls";
import { configuredMarketplaceOrigin, parseHttpOrigin } from "./marketplace-origin";
import { evaluationPolicyStatus, selectEvaluationUrl } from "./evaluation-connection";

export const connectionSettingsSchema = z
  .object({
    nemoUrl: z.string().trim().max(2048).optional(),
    nemoToken: z.string().trim().max(4096).optional(),
    databaseUrl: z.string().trim().max(4096).optional(),
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,24}$/)
      .optional(),
    databaseTls: z.enum(["url", "true"]).optional(),
    evaluationTls: z.enum(["skip", "verify"]).optional(),
    f5Tls: z.enum(["skip", "verify"]).optional(),
    nemoTls: z.enum(["skip", "verify"]).optional(),
    caMode: z.enum(["system", "custom"]).optional(),
    caPem: z.string().trim().max(64_000).optional(),
    f5Mode: z.enum(["disabled", "enabled"]).optional(),
    f5Url: z.string().trim().max(2048).optional(),
    f5Token: z.string().trim().max(4096).optional(),
    f5AdminIds: z.string().trim().max(4096).optional(),
    evaluationUrl: z.string().trim().max(2048).optional(),
  })
  .strict();
export type ConnectionSettings = z.infer<typeof connectionSettingsSchema>;

export const evaluationModeSchema = z.object({
  evaluationMode: z.enum(["real", "mock"]),
  connectionRevision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export function evaluationSwitchEnabled(env: NodeJS.ProcessEnv) {
  return env.MARKETPLACE_EVALUATION_MOCK_AVAILABLE === "true";
}

export function isUatEvaluationMock(env: NodeJS.ProcessEnv): boolean {
  return evaluationSwitchEnabled(env) && env.MARKETPLACE_EVALUATION_MODE === "mock";
}

// The mode always comes from Connections, never from the process environment.
export function withEvaluationMode(env: NodeJS.ProcessEnv, mode: "mock" | "real") {
  return evaluationDeployment({ ...env, MARKETPLACE_EVALUATION_MODE: evaluationSwitchEnabled(env) ? mode : "real" });
}

function reservedRunner(value?: string) {
  if (!value) return false;
  try {
    const { hostname, port } = new URL(value);
    return port === "18097" && (hostname === "[::1]" || /^localhost\.?$/.test(hostname) || /^127(?:\.\d+){3}$/.test(hostname));
  } catch { return false; }
}

export function evaluationDeployment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (isUatEvaluationMock(env)) {
    // Built-in evaluation needs neither a destination nor any external credentials.
    const active = { ...env };
    for (const key of Object.keys(active)) {
      if (key.startsWith("MARKETPLACE_EVALUATION_") &&
          key !== "MARKETPLACE_EVALUATION_MODE" && key !== "MARKETPLACE_EVALUATION_MOCK_AVAILABLE")
        delete active[key];
    }
    return active;
  }
  // Reject stale loopback Runner addresses even when switching is disabled.
  if (reservedRunner(env.MARKETPLACE_EVALUATION_URL)) {
    const active: NodeJS.ProcessEnv = { ...env, MARKETPLACE_EVALUATION_OVERRIDE_INVALID: "true" };
    delete active.MARKETPLACE_EVALUATION_URL;
    return active;
  }
  return env;
}

export function connectionOrigin(request: Request, env: NodeJS.ProcessEnv) {
  const url = new URL(request.url),
    supplied = request.headers.get("origin");
  // Use a deployment-pinned origin in both modes. Gateways may replace the
  // request host with an internal Service host; never trust forwarded headers
  // from the request as an alternative source of authority.
  const configured = configuredMarketplaceOrigin(env);
  const rejected = () =>
    new DeploymentError(
      "origin",
      "origin_mismatch",
      "Connection settings must be accessed from this Marketplace origin.",
      ["MARKETPLACE_PUBLIC_ORIGIN"],
      403,
    );
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") throw rejected();
  if (supplied !== null) {
    const origin = parseHttpOrigin(supplied);
    if (!origin) throw rejected();
    if (configured) {
      if (supplied !== configured) throw rejected();
    } else if (origin.host !== url.host) {
      // A browser sets this header based on the public URL before an ingress
      // rewrites Host. Keep the fallback scoped to unpinned V3 Demo requests.
      if (env.MARKETPLACE_V3_DEMO === "false" || fetchSite !== "same-origin") throw rejected();
    }
  }
  return configured || supplied || url.origin;
}

export function connectionEnvironment(
  request: Request,
  env: NodeJS.ProcessEnv,
  overrides: ConnectionSettings = {},
  savedEvaluation = false,
): NodeJS.ProcessEnv {
  const mode = env.MARKETPLACE_V3_DEMO ?? "true";
  if (!["true", "false"].includes(mode))
    throw new DeploymentError(
      "runtime",
      "demo_mode_invalid",
      "MARKETPLACE_V3_DEMO must be true or false.",
      ["MARKETPLACE_V3_DEMO"],
    );
  const origin = connectionOrigin(request, env);
  env = evaluationDeployment(env);
  if (mode === "false") return { ...env, MARKETPLACE_V3_DEMO: "false" };
  const evaluationMock = isUatEvaluationMock(env);
  const effective: NodeJS.ProcessEnv = {
    ...env,
    MARKETPLACE_DATA_MODE: "live",
    MARKETPLACE_V3_DEMO: "true",
    MARKETPLACE_PUBLIC_ORIGIN: origin,
    MARKETPLACE_CRUD_ONLY: "false",
    MARKETPLACE_V2_LOCAL_ACCESS: "false",
    MARKETPLACE_NEMO_AUTH_MODE: "token",
    MARKETPLACE_EVALUATION_TLS: (!evaluationMock && overrides.evaluationTls) || env.MARKETPLACE_EVALUATION_TLS || "skip",
    MARKETPLACE_F5_TLS: overrides.f5Tls || env.MARKETPLACE_F5_TLS || "skip",
    MARKETPLACE_NEMO_TLS: overrides.nemoTls || env.MARKETPLACE_NEMO_TLS || "skip",
  };
  if (!evaluationMock && overrides.evaluationUrl) {
    try {
      if (reservedRunner(overrides.evaluationUrl))
        throw new DeploymentError("evaluation", "evaluation_mock_reserved",
          "This local Runner address is retired. Configure the real Evaluation URL.", ["evaluationUrl"], 422);
      effective.MARKETPLACE_EVALUATION_URL = selectEvaluationUrl(overrides.evaluationUrl, env, origin);
      delete effective.MARKETPLACE_EVALUATION_OVERRIDE_INVALID;
      if (evaluationPolicyStatus(env).manualSetup && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(effective.MARKETPLACE_EVALUATION_URL).hostname))
        effective.MARKETPLACE_EVALUATION_MANUAL_TLS = "true";
    }
    catch (error) {
      if (!savedEvaluation || !(error instanceof DeploymentError) || error.component !== "evaluation") throw error;
      // A deployment change can invalidate yesterday's override. Keep the
      // workspace online, but do not silently send evaluation traffic elsewhere.
      effective.MARKETPLACE_EVALUATION_OVERRIDE_INVALID = "true";
      effective.MARKETPLACE_EVALUATION_URL = "";
    }
  }
  if (!["skip", "verify"].includes(effective.MARKETPLACE_NEMO_TLS!))
    throw new DeploymentError("nemo", "nemo_tls_invalid", "Choose skip or verify for NeMo certificate verification.", ["MARKETPLACE_NEMO_TLS"], 422);
  for (const [component, key] of [["evaluation", "MARKETPLACE_EVALUATION_TLS"], ["f5", "MARKETPLACE_F5_TLS"]] as const) {
    if (!["skip", "verify"].includes(effective[key]!))
      throw new DeploymentError(component, component + "_tls_invalid", "Choose skip or verify for certificate verification.", [key], 422);
  }
  // Default V3 does not use V1/V2 authoring, fixed actors or automatic browser tokens.
  for (const key of [
    "MARKETPLACE_DEMO_TOKEN",
    "GUARD_POLICY_AUTHORING_URL",
    "MARKETPLACE_F5_MOCK",
  ])
    delete effective[key];
  for (const key of ["GUARD_USERNAME", "GUARD_PASSWORD", "GUARD_PASSWORD_FILE"])
    delete effective[key];
  if (effective.GUARD_API_TOKEN !== undefined)
    delete effective.GUARD_API_TOKEN_FILE;
  if (overrides.nemoUrl) effective.GUARD_API_URL = overrides.nemoUrl;
  if (overrides.nemoToken) {
    effective.GUARD_API_TOKEN = overrides.nemoToken;
    effective.MARKETPLACE_NEMO_AUTH_MODE = "token";
    for (const key of [
      "GUARD_API_TOKEN_FILE",
      "GUARD_USERNAME",
      "GUARD_PASSWORD",
      "GUARD_PASSWORD_FILE",
    ])
      delete effective[key];
  }
  if (overrides.databaseUrl) {
    effective.MARKETPLACE_DATABASE_URL = overrides.databaseUrl;
    delete effective.MARKETPLACE_DATABASE_PASSWORD;
    delete effective.MARKETPLACE_DATABASE_PASSWORD_REQUIRED;
  }
  try {
    if (new URL(effective.MARKETPLACE_DATABASE_URL!).password) {
      delete effective.MARKETPLACE_DATABASE_PASSWORD;
      delete effective.MARKETPLACE_DATABASE_PASSWORD_REQUIRED;
    }
  } catch {
    /* The database validator reports malformed URLs without exposing them. */
  }
  if (overrides.workspaceId)
    effective.MARKETPLACE_WORKSPACE_ID = overrides.workspaceId;
  if (overrides.databaseTls === "true") effective.MARKETPLACE_DB_TLS = "true";
  if (overrides.databaseTls === "url") {
    delete effective.MARKETPLACE_DB_TLS;
    delete effective.MARKETPLACE_DB_CA_FILE;
  }
  if (overrides.caMode) {
    effective.MARKETPLACE_CONNECTION_CA_MODE = overrides.caMode;
    delete effective.MARKETPLACE_DB_CA_FILE;
    delete effective.MARKETPLACE_DB_CA_PEM;
    delete effective.MARKETPLACE_CONNECTION_CA_PEM;
    if (overrides.caMode === "custom") {
      try {
        if (!overrides.caPem?.includes("-----BEGIN CERTIFICATE-----"))
          throw new Error();
        createSecureContext({ ca: overrides.caPem });
      } catch {
        throw new DeploymentError(
          "runtime",
          "connection_ca_invalid",
          "Provide a valid trusted CA certificate bundle in Advanced settings.",
          ["caPem"],
          422,
        );
      }
      effective.MARKETPLACE_CONNECTION_CA_PEM = overrides.caPem;
      effective.MARKETPLACE_DB_CA_PEM = overrides.caPem;
    }
  }
  if (overrides.f5Mode === "disabled") {
    for (const key of [
      "MARKETPLACE_F5_ENABLED",
      "F5_API_URL",
      "F5_API_TOKEN",
      "F5_API_TOKEN_FILE",
      "F5_PROJECT_ADMIN_IDS",
    ])
      delete effective[key];
  } else {
    if (overrides.f5Mode === "enabled")
      effective.MARKETPLACE_F5_ENABLED = "true";
    if (overrides.f5Url) effective.F5_API_URL = overrides.f5Url;
    if (overrides.f5Token) {
      effective.F5_API_TOKEN = overrides.f5Token;
      delete effective.F5_API_TOKEN_FILE;
    }
    if (overrides.f5AdminIds)
      effective.F5_PROJECT_ADMIN_IDS = overrides.f5AdminIds;
  }
  return effective;
}
