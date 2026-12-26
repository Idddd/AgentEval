import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { upstreamFailure } from "./diagnostics";
import { deleteNemoBackup, nemoDefinitionDigest } from "./nmgr-trash-nemo";
import type { NmgrRemote } from "./nmgr";

const policy = { kind: "Guardrail", id: "mp-test-gr-v1", name: "Personal data", revision: 2 } as const;
const profile = { kind: "Profile", id: "remote-profile", name: "MP test pf v1 Support", revision: 3 } as const;
const policyDetail = { id: policy.id, definition: { metadata: { id: policy.id, name: policy.name } }, revision: 2, published_version: null };
const profileDetail = { id: profile.id, name: profile.name, draftRevision: 3, versions: [] };
const identity = { createdAt: "2026-01-20T02:45:59.000Z", projectId: "project-a" };
const impact = { resourceId: profile.id, telemetryFresh: true, incomingRequestCount: 0, activeRouterCount: 0, requiresSecondConfirmation: false };
const missing = (resource: string, id: string) => upstreamFailure("nemo", "nemo_http_404", "NeMo not found.",
  Response.json({ error: { code: "not_found", message: resource + " " + id + " was not found." } }, { status: 404 }));

function fixture(target: typeof policy | typeof profile) {
  const path = target === policy ? "/policies/" + policy.id : "/guardrails/" + profile.id;
  const readPath = target === policy ? path + "/definition" : path;
  let gone = false;
  const request = vi.fn<NmgrRemote["request"]>(async (url, method) => {
    if (method === "DELETE" && url === path) { gone = true; return null; }
    if (url === readPath && method === "GET") {
      if (gone) throw await missing(target === policy ? "Policy definition" : "Guardrail", target.id);
      return target === policy ? policyDetail : profileDetail;
    }
    if (target === profile && method === "GET" && url === path + "/deletion-impact") return impact;
    throw new Error("Unexpected request");
  });
  return { request, path, readPath };
}

it("deletes only the bound Policy and verifies removal after an empty 204", async () => {
  const f = fixture(policy);
  f.request.mockResolvedValueOnce({ ...policyDetail, published_version: "1.0" });
  await deleteNemoBackup(f, { ...policy, version: "1.0" });
  await deleteNemoBackup(f, { ...policy, version: "1.0" });
  expect(f.request.mock.calls).toEqual([[f.readPath, "GET"], [f.path, "DELETE"], [f.readPath, "GET"], [f.readPath, "GET"]]);
});

it("hashes complete JSON, preserving array order and sorting nested keys including numeric ones", () => {
  const expected = createHash("sha256").update('{"a":[{"10":true,"2":null},"b"],"b":"客户"}').digest("hex");
  expect(nemoDefinitionDigest({ b: "客户", a: [{ 2: null, 10: true }, "b"] })).toBe(expected);
  expect(nemoDefinitionDigest({ a: ["b", { 10: true, 2: null }], b: "客户" })).not.toBe(expected);
});

it("checks the complete saved definition, independent of storage key order", async () => {
  const f = fixture(policy);
  const metadata = { ...policyDetail.definition.metadata, description: "Block account details" };
  const rules = [{ detector: { ref: "text/keyword" } }];
  f.request.mockResolvedValueOnce({ ...policyDetail, ...identity, definition: { metadata, rules } });
  await deleteNemoBackup(f, { ...policy, ...identity, definitionDigest: nemoDefinitionDigest({ rules, metadata }) });
  expect(f.request).toHaveBeenCalledWith(f.path, "DELETE");
});

it.each([{ rules: [] }, { metadata: { ...policyDetail.definition.metadata, description: "Replaced" } }])(
  "refuses a different Policy body even at the same revision (%j)", async patch => {
    const f = fixture(policy);
    f.request.mockResolvedValueOnce({ ...policyDetail, ...identity, definition: { ...policyDetail.definition, ...patch } });
    await expect(deleteNemoBackup(f, { ...policy, ...identity, definitionDigest: nemoDefinitionDigest(policyDetail.definition) }))
      .rejects.toMatchObject({ status: 409 });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

it.each([{ createdAt: "2026-01-21T02:45:59.000Z" }, { projectId: "project-b" }, { createdAt: undefined }, { projectId: undefined }])(
  "rejects missing or changed creation evidence for both NeMo resources (%j)", async patch => {
    for (const target of [policy, profile]) {
      const f = fixture(target);
      f.request.mockResolvedValueOnce({ ...(target === policy ? policyDetail : profileDetail), ...identity, ...patch });
      await expect(deleteNemoBackup(f, { ...target, ...identity })).rejects.toMatchObject({ status: 409 });
      expect(f.request).toHaveBeenCalledTimes(1);
    }
  });

it.each([{ origin: "imported" }, { projectId: null }])("rejects external and platform Profiles (%j)", async patch => {
  const f = fixture(profile);
  f.request.mockResolvedValueOnce({ ...profileDetail, ...patch });
  await expect(deleteNemoBackup(f, profile)).rejects.toMatchObject({ status: 409 });
  expect(f.request).toHaveBeenCalledTimes(1);
});

it("deletes an unreferenced Profile through the controller without confirming traffic", async () => {
  const f = fixture(profile);
  f.request.mockResolvedValueOnce({ ...profileDetail, ...identity, origin: "local", versions: [{ version: "r1", status: "ready", sourceDraftRevision: 3 }] });
  await deleteNemoBackup(f, { ...profile, ...identity, version: "r1" });
  await deleteNemoBackup(f, profile);
  expect(f.request.mock.calls).toEqual([[f.path, "GET"], [f.path + "/deletion-impact", "GET"],
    [f.path, "DELETE", { reason: expect.any(String), confirmRecentTraffic: false }], [f.path, "GET"], [f.path, "GET"]]);
});

it.each([{ revision: 0 }, { revision: 1.5 }, { id: "built-in" }, { id: "mp-../a" }, { id: ".." }])(
  "refuses incomplete or non-Workspace identifiers before contacting NeMo (%j)", async patch => {
    const f = fixture(policy);
    await expect(deleteNemoBackup(f, { ...policy, ...patch })).rejects.toMatchObject({ status: 409 });
    expect(f.request).not.toHaveBeenCalled();
  });

it.each([{ id: "wrong" }, { revision: 0 }, { revision: 4 }, { source: "built_in" }, { published_version: "other" },
  { definition: { metadata: { id: "other", name: policy.name } } }, { definition: { metadata: { id: policy.id, name: "changed" } } }])(
  "checks Policy identity, origin, revision and publication (%j)", async patch => {
    const f = fixture(policy);
    f.request.mockResolvedValueOnce({ ...policyDetail, ...patch });
    await expect(deleteNemoBackup(f, policy)).rejects.toMatchObject({ status: 409 });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

it.each([{ name: "renamed" }, { draftRevision: 5 }, { versions: undefined },
  { versions: [{ version: "r1", status: "ready", sourceDraftRevision: 2 }] },
  { versions: [{ version: "r1", status: "pending", sourceDraftRevision: 3 }] },
  { versions: [{ version: "r1", status: "ready", sourceDraftRevision: 3 }, { version: "r2" }] }])(
  "refuses Profile drift and additional releases (%j)", async patch => {
    const f = fixture(profile);
    f.request.mockResolvedValueOnce({ ...profileDetail, versions: [{ version: "r1", status: "ready", sourceDraftRevision: 3 }], ...patch });
    await expect(deleteNemoBackup(f, { ...profile, version: "r1" })).rejects.toMatchObject({ status: 409 });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

it.each([{ resourceId: "different" }, { telemetryFresh: false }, { activeRouterCount: 1 }, { incomingRequestCount: 3 },
  { requiresSecondConfirmation: true }, { activeRouterCount: undefined }])("refuses unsafe or unknown impact (%j)", async patch => {
  const f = fixture(profile);
  f.request.mockResolvedValueOnce(profileDetail).mockResolvedValueOnce({ ...impact, ...patch });
  await expect(deleteNemoBackup(f, profile)).rejects.toMatchObject({ status: 409 });
  expect(f.request).toHaveBeenCalledTimes(2);
});

it("retains the backup when NeMo detects references without disclosing upstream text", async () => {
  const f = fixture(policy);
  const conflict = await upstreamFailure("nemo", "nemo_http_409", "Could not delete.",
    Response.json({ error: { code: "policy_in_use", message: "Private data" } }, { status: 409 }));
  f.request.mockResolvedValueOnce(policyDetail).mockRejectedValueOnce(conflict);
  await expect(deleteNemoBackup(f, policy)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^NeMo still references/) });
  expect(f.request).toHaveBeenCalledTimes(2);
});

it("does not mistake gateway, route or wrong-object 404 responses for a missing resource", async () => {
  for (const error of [await upstreamFailure("nemo", "nemo_http_404", "Check routing.", new Response("", { status: 404 })),
    await missing("Policy definition", "other"), await missing("Route", policy.id)]) {
    const f = fixture(policy);
    f.request.mockRejectedValueOnce(error);
    await expect(deleteNemoBackup(f, policy)).rejects.toMatchObject({ status: 404 });
    expect(f.request).toHaveBeenCalledTimes(1);
  }
});

it("keeps the backup if a successful delete cannot be confirmed", async () => {
  const f = fixture(policy);
  f.request.mockResolvedValueOnce(policyDetail).mockResolvedValueOnce(null);
  await expect(deleteNemoBackup(f, policy)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/still returns/) });
});

it("does not accept a 404 from the impact endpoint as proof of Profile removal", async () => {
  const f = fixture(profile);
  f.request.mockResolvedValueOnce(profileDetail).mockRejectedValueOnce(await missing("Guardrail", profile.id));
  await expect(deleteNemoBackup(f, profile)).rejects.toMatchObject({ status: 404 });
  expect(f.request).toHaveBeenCalledTimes(2);
});

it("retains the backup on lost response and accepts a later exact readback without repeating the delete", async () => {
  const f = fixture(policy);
  f.request.mockResolvedValueOnce(policyDetail).mockRejectedValueOnce(new Error("private network details"))
    .mockRejectedValueOnce(await missing("Policy definition", policy.id));
  await expect(deleteNemoBackup(f, policy)).rejects.toMatchObject({ code: "nemo_cleanup_unverified" });
  await deleteNemoBackup(f, policy);
  expect(f.request.mock.calls).toEqual([[f.readPath, "GET"], [f.path, "DELETE"], [f.readPath, "GET"]]);
});
