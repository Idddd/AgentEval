import { describe, expect, it, vi } from "vitest";
import { DeploymentError, upstreamFailure } from "./diagnostics";
import { createF5Client, type F5Remote } from "./f5-client";
import { deleteF5Backup } from "./nmgr-trash-f5";

const sourceId = "f5-test";
const id = "0195b395-4c48-7061-833c-e78e946969ba";
const version = "01982c91-c665-7082-a8b8-b400bac9ec4d";
const name = "Retention check";
const guard = { kind: "Guardrail", id, name, sourceId, version } as const;
const profile = { kind: "Profile", id, name, sourceId, friendlyId: "mp-retention-v1" } as const;
const scanner = { id, name, vendored: false, packageId: null, versionMeta: { id: version }, availability: { global: false, projectIds: [] } };
const project = { id, name, friendlyId: profile.friendlyId, type: "app", deploymentStatus: "draft", config: { providers: [] } };
const absent = async () => upstreamFailure("f5", "f5_http_404", "Not found", Response.json({ message: "Scanner not found" }, { status: 404 }));

function fixture() {
  const request = vi.fn<F5Remote["request"]>();
  const remote = { sourceId, adminIds: [], request };
  return { request, remote };
}

describe("F5 cleanup of Workspace creation receipts", () => {
  it("deletes a draft project by ID, verifies removal and accepts a retry without a second DELETE", async () => {
    const calls: string[] = [];
    let removed = false;
    const remote = createF5Client({ base: "https://f5.test/backend/v1", token: "test", sourceId, adminIds: [] }, async (url, init) => {
      calls.push(init?.method + " " + new URL(String(url)).pathname);
      if (removed) return Response.json({ error: { message: "Project not found" } }, { status: 404 });
      if (init?.method === "DELETE") {
        removed = true;
        return Response.json({ message: "Project deleted" });
      }
      return Response.json({ project });
    });
    await deleteF5Backup(remote, profile);
    await deleteF5Backup(remote, profile);
    expect(calls).toEqual(["GET", "DELETE", "GET", "GET"].map(method => method + " /backend/v1/projects/" + id));
  });
  it("requires the current immutable version and the empty reverse lookup before deleting a scanner", async () => {
    const calls: string[] = [];
    const remote = createF5Client({ base: "https://f5.test/backend/v1", token: "test", sourceId, adminIds: [] }, async (url, init) => {
      calls.push(init?.method + " " + new URL(String(url)).pathname);
      if (calls.length === 1) return Response.json({ scanner });
      if (calls.length === 2) return Response.json({ items: [], total: 0, next: null });
      if (calls.length === 3) return Response.json({ message: "Guardrail deleted" });
      return Response.json({ message: "Guardrail not found" }, { status: 404 });
    });
    await deleteF5Backup(remote, guard);
    const path = "/backend/v1/scanners/" + id;
    expect(calls).toEqual(["GET " + path, "GET /backend/v1/ui/scanners/" + id + "/projects", "DELETE " + path, "GET " + path]);
  });
  it.each([
    { ...guard, id: "../scanners" }, { ...guard, sourceId: "somewhere-else" }, { ...guard, version: "v1" },
    { ...profile, friendlyId: "user-project" },
  ])("rejects an invalid or wrong-instance receipt before querying F5", async target => {
    const { request, remote } = fixture();
    await expect(deleteF5Backup(remote, target)).rejects.toMatchObject({ status: 409 });
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    { id: version }, { name: "changed" }, { friendlyId: "mp-other" }, { deploymentStatus: "live" },
    { type: "chat" }, { config: { providers: [{ id: "external" }] } },
  ])("preserves changed, connected or live projects", async patch => {
    const { request, remote } = fixture();
    request.mockResolvedValue({ project: { ...project, ...patch } });
    await expect(deleteF5Backup(remote, profile)).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([
    { id: version }, { name: "other" }, { versionMeta: { id } }, { packageId: version }, { vendored: true },
    { vendored: undefined }, { availability: { global: true } },
  ])("preserves vendor, packaged, global, unknown or changed scanners", async patch => {
    const { request, remote } = fixture();
    request.mockResolvedValue({ scanner: { ...scanner, ...patch } });
    await expect(deleteF5Backup(remote, guard)).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([{ projects: [project] }, { items: [], total: 1 }, { projects: [], next: "more" }, { total: 0 }, null])
    ("never deletes referenced scanners or trusts incomplete reference lists", async refs => {
      const { request, remote } = fixture();
      request.mockResolvedValueOnce({ scanner }).mockResolvedValueOnce(refs);
      await expect(deleteF5Backup(remote, guard)).rejects.toThrow(/references/);
      expect(request).toHaveBeenCalledTimes(2);
    });
  it("keeps a scanner with explicit project access even when there are no enabled references", async () => {
    const { request, remote } = fixture();
    request.mockResolvedValueOnce({ scanner: { ...scanner, availability: { global: false, projectIds: [id] } } })
      .mockResolvedValueOnce({ projects: [] });
    await expect(deleteF5Backup(remote, guard)).rejects.toThrow(/references/);
    expect(request.mock.calls.some(([, method]) => method === "DELETE")).toBe(false);
  });
  it("does not misinterpret an unavailable reverse lookup, proxy 404 or wrong-resource 404 as removal", async () => {
    const { request, remote } = fixture();
    const missing = await absent();
    request.mockResolvedValueOnce({ scanner }).mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(await upstreamFailure("f5", "f5_http_404", "Proxy", new Response("Not found", { status: 404 })))
      .mockRejectedValueOnce(missing);
    await expect(deleteF5Backup(remote, guard)).rejects.toBe(missing);
    await expect(deleteF5Backup(remote, guard)).rejects.toThrow("Proxy");
    await expect(deleteF5Backup(remote, profile)).rejects.toBe(missing);
    expect(request.mock.calls.some(([, method]) => method === "DELETE")).toBe(false);
  });
  it("does not accept a success response if F5 still returns the resource", async () => {
    const { request, remote } = fixture();
    request.mockResolvedValueOnce({ project }).mockResolvedValueOnce({ message: "Project deleted" }).mockResolvedValueOnce({ project });
    await expect(deleteF5Backup(remote, profile)).rejects.toThrow(/still returns/);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("reconciles a lost response by readback, without replaying the write", async () => {
    const { request, remote } = fixture();
    request.mockResolvedValueOnce({ scanner }).mockResolvedValueOnce({ projects: [] })
      .mockRejectedValueOnce(new DeploymentError("f5", "f5_unreachable", "Timeout", [], 502))
      .mockRejectedValueOnce(await absent());
    await deleteF5Backup(remote, guard);
    expect(request.mock.calls.filter(([, method]) => method === "DELETE")).toHaveLength(1);
  });
});
