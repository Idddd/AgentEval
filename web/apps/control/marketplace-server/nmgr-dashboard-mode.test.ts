import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Entity } from "../src/features/nmgr/model";
import type { NmgrActor, NmgrDocument, NmgrPersistence } from "./nmgr";
import { profileProtectionMode } from "./nmgr-dashboard-mode";
import { StoreError } from "./marketplace-db";

const user: NmgrActor = { id: "user", name: "Requestor", role: "User", unit: "ISS" };
const admin: NmgrActor = { ...user, id: "approver", role: "User Admin" };
const proposal = () => ({ action: "propose", mode: "bypass", expectedGeneration: 4, reason: "Incident review", requestId: randomUUID() });
const review = (proposalId: string, action = "approve") => ({ action, proposalId, requestId: randomUUID() });

function fixture() {
  const entity = { id: "local", unit: "ISS", kind: "Profile", provider: "NeMo", deployed: 1, version: 2 } as Entity;
  const doc: NmgrDocument = { revision: 7, state: { entities: [entity], audit: [] }, bindings: { "local@1": { guardrailId: "live/id", released: true }, "local@2": { guardrailId: "draft" } }, jobs: {}, authors: {}, requestors: {}, requests: {} };
  const records = new Map<string, unknown>([["nmgr:ws", doc]]);
  let locked = false;
  const db: NmgrPersistence = {
    async exclusive(fn) { expect(locked).toBe(false); locked = true; try { return await fn(); } finally { locked = false; } },
    async readDocument<T>(id: string) { return structuredClone(records.get(id)) as T | undefined; },
    async writeDocument(id, value) { expect(locked).toBe(true); records.set(id, structuredClone(value)); },
  };
  const settings = { guardrailId: "live/id", generation: 4, mode: "monitor", appliedMode: "monitor", ready: true, status: "waiting", applied: 0, total: 0, runners: [], updatedAt: null, updatedBy: null, reason: "" };
  let loseResponse = false;
  const remote = { request: vi.fn(async (path: string, method?: string, body?: any) => {
    expect(locked).toBe(false);
    expect(path).toBe("/guardrails/live%2Fid/protection-mode");
    if (method === "PATCH") {
      if (body.expectedGeneration !== settings.generation) throw new StoreError(409, "Stale");
      Object.assign(settings, { generation: 15, mode: body.mode, reason: body.reason });
      if (loseResponse) throw new Error("Network interrupted");
    }
    return structuredClone(settings);
  }) };
  return { db, doc, settings, remote, interrupt: () => { loseResponse = true; },
    run: (actor: NmgrActor = user, body?: unknown) => profileProtectionMode(db, "ws", actor, "local", remote, body),
    patches: () => remote.request.mock.calls.filter(call => call[1] === "PATCH"),
  };
}

it("preserves desired and applied modes and applies exactly the independently approved request", async () => {
  const f = fixture(), request = proposal();
  expect((await f.run()).settings.generation).toBe(4);
  const [entry] = (await f.run(user, request)).proposals;
  expect(entry).toMatchObject({ status: "pending", requestedBy: user.id, mode: "bypass" });
  expect((await f.run(user, request)).proposals).toHaveLength(1);
  expect(f.patches()).toHaveLength(0);
  for (const actor of [user, { ...admin, id: user.id }, { ...admin, role: "IT Admin" } as NmgrActor, { ...admin, unit: "Other" }]) {
    await expect(f.run(actor, review(entry!.id))).rejects.toBeDefined();
  }
  await expect(f.run(admin, { ...review(entry!.id), mode: "monitor" })).rejects.toBeDefined();
  expect(f.patches()).toHaveLength(0);
  const approval = review(entry!.id);
  const saved = await f.run(admin, approval);
  expect(saved.settings).toMatchObject({ mode: "bypass", appliedMode: "monitor", status: "waiting" });
  expect(saved.proposals[0]).toMatchObject({ status: "submitted", reviewedBy: admin.id });
  await f.run(admin, approval);
  expect(f.patches()).toHaveLength(1);
  expect(f.patches()[0]![2]).toMatchObject({ mode: "bypass", expectedGeneration: 4, reason: expect.stringContaining(entry!.id) });
});

it("rejects only the specified proposal and refuses stale approval without touching NeMo", async () => {
  const f = fixture(), request = proposal(), id = (await f.run(user, request)).proposals[0]!.id;
  await expect(f.run(admin, review(randomUUID()))).rejects.toMatchObject({ status: 404 });
  expect((await f.run(admin, review(id, "reject"))).proposals[0]?.status).toBe("rejected");
  await expect(f.run(admin, review(id))).rejects.toMatchObject({ status: 409 });
  const next = (await f.run(user, proposal())).proposals[0]!;
  f.settings.generation++;
  await expect(f.run(admin, review(next.id))).rejects.toMatchObject({ status: 409 });
  expect((await f.run()).proposals[0]?.status).toBe("stale");
  expect(f.patches()).toHaveLength(0);
});

it("recovers a lost upstream response only with matching proposal evidence", async () => {
  for (const overwritten of [false, true]) {
    const f = fixture(), id = (await f.run(user, proposal())).proposals[0]!.id;
    f.interrupt();
    await expect(f.run(admin, review(id))).rejects.toBeDefined();
    if (overwritten) Object.assign(f.settings, { generation: 16, reason: "Changed independently" });
    expect((await f.run()).proposals[0]?.status).toBe(overwritten ? "uncertain" : "submitted");
    expect(f.patches()).toHaveLength(1);
  }
});

it("blocks inaccessible, unbound and foreign-provider targets before contacting upstream", async () => {
  const f = fixture();
  await expect(f.run({ ...user, unit: "Other" })).rejects.toMatchObject({ status: 404 });
  f.doc.state.entities[0]!.provider = "F5";
  await expect(f.run()).rejects.toMatchObject({ status: 409 });
  f.doc.state.entities[0]!.provider = "NeMo"; delete f.doc.bindings["local@1"];
  await expect(f.run()).rejects.toMatchObject({ status: 409 });
  expect(f.remote.request).not.toHaveBeenCalled();
});

it("serializes approvals while the provider update is in flight", async () => {
  const f = fixture(), id = (await f.run(user, proposal())).proposals[0]!.id;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const dispatch = f.remote.request.getMockImplementation()!;
  f.remote.request.mockImplementation(async (path, method, body) => {
    if (method === "PATCH") { entered(); await gate; }
    return dispatch(path, method, body);
  });
  const approval = review(id), initial = f.run(admin, approval);
  await started;
  expect((await f.run(admin, approval)).proposals[0]?.status).toBe("applying");
  await expect(f.run({ ...admin, id: "second-approver" }, review(id))).rejects.toMatchObject({ status: 409 });
  release();
  expect((await initial).proposals[0]?.status).toBe("submitted");
  expect(f.patches()).toHaveLength(1);
});

it("records a provider generation conflict between the preflight read and conditional PATCH", async () => {
  const f = fixture(), id = (await f.run(user, proposal())).proposals[0]!.id;
  const dispatch = f.remote.request.getMockImplementation()!;
  f.remote.request.mockImplementation(async (path, method, body) => {
    if (method === "PATCH") Object.assign(f.settings, { generation: 8, mode: "bypass", reason: "Independent change" });
    return dispatch(path, method, body);
  });
  await expect(f.run(admin, review(id))).rejects.toMatchObject({ status: 409 });
  expect((await f.run()).proposals[0]?.status).toBe("stale");
  expect(f.patches()).toHaveLength(1);
});
