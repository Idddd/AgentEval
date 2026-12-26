import { z } from "zod";
import { unifiedConfigSchema } from "../src/features/business-demo/evaluation";
import { connectionSettingsSchema } from "./nmgr-connection-config";

export const evaluationSampleSchema = z.object({
  evaluation_session_id: z.string().uuid().meta({ writeOnly: true }), case_id: z.string().trim().min(1).max(160),
  input: z.string().min(1).max(100000), scanDirection: z.enum(["request", "response"]),
}).strict();

export const evaluationSelection = z.object({
  target: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  revision: z.string().regex(/^[\w:./-]{1,256}$/),
  dataset_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  dataset_version: z.number().int().positive(),
}).strict();

export const draftSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/), kind: z.enum(["Guardrail", "Profile"]),
  name: z.string().trim().min(1).max(100), description: z.string().trim().min(1).max(2000),
  location: z.string().trim().min(1).max(100), mandatory: z.boolean(), refs: z.array(z.string()).max(128),
  upgradeRefs: z.array(z.string().min(1)).max(128).optional(),
  attributes: z.object({ bu: z.string().max(100), agent: z.string().max(100), data: z.string().max(100) }).strict(),
  threshold: z.number().min(0).max(100), approver: z.string().trim().min(1).max(160).optional(), provider: z.enum(["NeMo", "F5"]).optional(),
}).strict();
export const caseSchema = z.object({ input: z.string().min(1).max(8000), expected: z.enum(["allow", "block"]), phase: z.enum(["input", "output"]).default("input") }).strict();
const envelope = { requestId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() };
export const purgeSchema = z.object({ ...envelope, deleteUpstream: z.literal(true).optional(), ids: z.array(z.string().regex(/^[a-z][a-z0-9-]{2,63}$/)).min(1).max(500) }).strict();
const commands = [
  purgeSchema.extend({ type: z.literal("purge") }),
  z.object({ ...envelope, type: z.literal("restore"), id: z.string() }).strict(),
  z.object({ ...envelope, expectedRevision: envelope.expectedRevision.optional(), type: z.literal("create"), draft: draftSchema }).strict(),
  z.object({ ...envelope, type: z.enum(["edit", "revise"]), draft: draftSchema }).strict(),
  z.object({ ...envelope, type: z.literal("action"), id: z.string(), reviewRunId: z.string().trim().min(1).max(256).optional(), action: z.enum(["implement", "request-evaluation", "request", "return-to-tech", "approve", "reject", "deploy", "cancel", "decommission"]), reason: z.string().max(2000).optional(), config: unifiedConfigSchema.strict().optional(), provider: z.enum(["NeMo", "F5"]).optional() }).strict(),
  z.object({ ...envelope, type: z.enum(["advance", "reconcile"]), id: z.string(), remoteId: z.string().uuid().optional() }).strict(),
] as const;
const evaluate = z.object({ ...envelope, type: z.literal("evaluate"), id: z.string(), dataset: z.string().trim().min(1).max(160), evaluation: evaluationSelection }).strict();
export const commandSchema = z.discriminatedUnion("type", [...commands, evaluate]);
// Internal provider adapter tests exercise native jobs without an HTTP transport.
export const nativeCommandSchema = z.discriminatedUnion("type", [...commands,
  evaluate.partial({ evaluation: true }).extend({ cases: z.array(caseSchema).max(500).optional() }),
]);
export const connectionTestSchema = z.object({
  target: z.enum(["nemoUrl", "nemoToken", "databaseUrl", "f5Url", "f5Token", "evaluationUrl"]),
  settings: connectionSettingsSchema.optional(),
}).strict();
