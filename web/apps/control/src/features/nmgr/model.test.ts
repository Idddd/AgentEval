import { describe, expect, it } from "vitest";
import { emptyConfig } from "../business-demo/evaluation";
import {
  seed,
  transition,
  addEntity,
  editEntity,
  reviseEntity,
  allowed,
  accounts,
  canAuthor,
  deployedEntity,
  profilesUsingGuardrail,
  type Entity,
  type Kind,
  type State,
} from "./model";
const test = { dataset: "Acceptance", cases: 24 };
it("preserves the deployed provider while the next revision changes provider", () => {
  const state = seed();
  const guard = state.entities.find((item) => item.kind === "Guardrail")!;
  delete guard.provider;
  let next = reviseEntity(state, guard, "User");
  const revised = next.entities.find((item) => item.id === guard.id)!;
  expect(revised.revisions?.[1]?.provider).toBe("NeMo");
  revised.provider = "F5";
  expect(deployedEntity(revised).provider).toBe("NeMo");
  delete revised.revisions![1]!.provider;
  expect(deployedEntity(revised).provider).toBe("NeMo");
});
function draft(kind: Kind) {
  const state = seed();
  const item = state.entities.find((e) => e.kind === kind)!;
  return { id: item.id, state: reviseEntity(state, item, "User") };
}
function configure(state: State, id: string) {
  const e = state.entities.find((e) => e.id === id)!;
  return transition(state, id, "implement", "IT Admin", {
    policies: e.policies,
    ...(e.config ? { config: e.config } : {}),
  });
}
describe.each(["Guardrail"] as Kind[])("%s role workflow", (kind) => {
  it("requires technical testing, business request, approval and technical deployment", () => {
    let { state, id } = draft(kind);
    expect(state.entities.find((e) => e.id === id)?.status).toBe("DRAFT");
    for (const role of accounts) {
      expect(canAuthor(role)).toBe(role === "User");
      expect(
        allowed(
          state.entities.find((e) => e.id === id)!,
          "implement",
          role,
        ),
      ).toBe(role === "IT Admin");
      expect(() => transition(state, id, "deploy", role)).toThrow();
    }
    state = configure(state, id);
    expect(() => transition(state, id, "test-pass", "User", test)).toThrow();
    state = transition(state, id, "test-fail", "IT Admin", test);
    expect(() => transition(state, id, "request", "User")).toThrow();
    expect(() => transition(state, id, "test-pass", "User", test)).toThrow();
    state = transition(state, id, "test-pass", "IT Admin", test);
    expect(() => transition(state, id, "test-pass", "User", test)).toThrow();
    expect(() => transition(state, id, "request", "IT Admin")).toThrow();
    state = transition(state, id, "request", "User");
    for (const role of accounts)
      expect(
        allowed(
          state.entities.find((e) => e.id === id)!,
          "test-pass",
          role,
        ),
      ).toBe(false);
    expect(() => transition(state, id, "approve", "User")).toThrow();
    state = transition(state, id, "approve", "User Admin");
    expect(() => transition(state, id, "deploy", "User Admin")).toThrow();
    state = transition(state, id, "deploy", "IT Admin");
    expect(state.entities.find((e) => e.id === id)).toMatchObject({
      status: "DEPLOYED",
      version: 2,
      deployed: 2,
      signedBy: "User Admin",
    });
  });
  it.each(["edit", "reject", "reconfigure"])(
    "invalidates technical evidence after %s while retaining history",
    (action) => {
      let { state, id } = draft(kind);
      state = configure(state, id);
      state = transition(state, id, "test-pass", "IT Admin", test);
      if (action === "edit")
        state = editEntity(
          state,
          {
            ...state.entities.find((e) => e.id === id)!,
            description: "Updated requirements",
          },
          "User",
        );
      if (action === "reject") {
        state = transition(state, id, "request", "User");
        state = transition(state, id, "reject", "User Admin", {
          reason: "Review coverage",
        });
      }
      if (action === "reconfigure") {
        state = transition(state, id, "test-fail", "IT Admin", test);
        state = configure(state, id);
      }
      if (action === "edit") state = configure(state, id);
      expect(
        state.entities.find((e) => e.id === id)!.runs.length,
      ).toBeGreaterThan(1);
      expect(() => transition(state, id, "test-pass", "User", test)).toThrow();
      expect(() => transition(state, id, "request", "User")).toThrow();
      state = transition(state, id, "test-pass", "IT Admin", test);
      expect(
        allowed(
          state.entities.find((e) => e.id === id)!,
          "request",
          "User",
        ),
      ).toBe(true);
    },
  );
});
it("validates references, mandatory bindings, threshold and duplicate IDs", () => {
  const state = seed(),
    p = state.entities.find((e) => e.kind === "Profile")!,
    g = state.entities[0]!;
  expect(() => addEntity(state, p)).toThrow("taken");
  expect(() =>
    addEntity(state, { ...p, id: "new-profile", refs: [g.id, g.id] }),
  ).toThrow("only once");
  expect(() =>
    addEntity(state, { ...p, id: "new-profile", refs: ["missing"] }),
  ).toThrow("deployed");
  for (const threshold of [NaN, -1, 101])
    expect(() =>
      addEntity(state, { ...p, id: "new-profile", threshold }),
    ).toThrow("threshold");
  const mandatory = { ...g, mandatory: true };
  expect(() =>
    addEntity(
      { ...state, entities: [mandatory, ...state.entities.slice(1)] },
      { ...p, id: "new-profile", refs: [] },
    ),
  ).toThrow();
  expect(() =>
    addEntity(state, { ...p, id: "new-profile" }, "User Admin"),
  ).toThrow("Only User");
});
it("preserves deployed snapshots and prevents business edits from changing technical configuration", () => {
  const state = seed(),
    old = state.entities[0]!;
  const next = reviseEntity(
    state,
    {
      ...old,
      config: { ...old.config!, content: "changed" },
      policies: ["changed"],
    },
    "User",
  );
  const item = next.entities.find((e) => e.id === old.id)!;
  expect(item).toMatchObject({
    status: "DRAFT",
    version: 2,
    deployed: 1,
    config: old.config,
    policies: old.policies,
  });
  expect(item.revisions?.[1]?.name).toBe(old.name);
  expect(item.runs).toEqual(old.runs);
});

it("requires a passing Profile evaluation before sign-off and activates the approved revision", () => {
  let { state, id } = draft("Profile");
  expect(() => transition(state, id, "implement", "IT Admin", test)).toThrow();
  for (const role of accounts.filter(role => role !== "User"))
    expect(() => transition(state, id, "request-evaluation", role)).toThrow();

  state = transition(state, id, "request-evaluation", "User");
  expect(state.entities.find((e) => e.id === id)?.status).toBe("TEST READY");
  expect(() => transition(state, id, "request", "User")).toThrow();
  expect(() => transition(state, id, "test-pass", "User", test)).toThrow();

  state = transition(state, id, "test-fail", "IT Admin", test);
  expect(state.entities.find((e) => e.id === id)?.status).toBe("TEST FAILED");
  expect(() => transition(state, id, "request", "User")).toThrow();

  state = transition(state, id, "test-pass", "IT Admin", test);
  expect(state.entities.find((e) => e.id === id)?.status).toBe("TEST PASSED");
  expect(() => transition(state, id, "request", "IT Admin")).toThrow();
  state = transition(state, id, "request", "User");
  expect(state.entities.find((e) => e.id === id)?.status).toBe("SIGNOFF REQUESTED");
  state = transition(state, id, "reject", "User Admin", { reason: "Clarify scope" });
  expect(state.entities.find((e) => e.id === id)?.status).toBe("DRAFT");
  // Rejection invalidates the old evidence; V3 requires a fresh evaluation.
  state = transition(state, id, "request-evaluation", "User");
  state = transition(state, id, "test-pass", "IT Admin", test);
  state = transition(state, id, "request", "User");
  state = transition(state, id, "approve", "User Admin");
  expect(state.entities.find((e) => e.id === id)).toMatchObject({
    status: "SIGNED OFF",
    deployed: 2,
  });
  expect(state.entities.find((e) => e.id === id)?.runs.length).toBe(3);
});

describe("terminal lifecycle states", () => {
  it("cancels an unsigned local Guardrail by User and rejects every later transition", () => {
    let { state, id } = draft("Guardrail");
    expect(() => transition(state, id, "cancel", "IT Admin")).toThrow();
    state = transition(state, id, "cancel", "User", { reason: "No longer needed" });
    expect(state.entities.find((e) => e.id === id)?.status).toBe("CANCELED");
    expect(state.audit[0]?.action).toBe("cancel: No longer needed");
    expect(() => transition(state, id, "cancel", "User")).toThrow();
    expect(() => transition(state, id, "implement", "IT Admin", {
      policies: ["control"],
      config: emptyConfig(),
    })).toThrow();
  });
  it("decommissions a signed-off Guardrail only through the approver and ends the lifecycle", () => {
    let { state, id } = draft("Guardrail");
    state = configure(state, id);
    state = transition(state, id, "test-pass", "IT Admin", test);
    state = transition(state, id, "request", "User");
    state = transition(state, id, "approve", "User Admin");
    expect(() => transition(state, id, "cancel", "User")).toThrow();
    expect(() => transition(state, id, "decommission", "User")).toThrow();
    state = transition(state, id, "decommission", "User Admin", { reason: "Retired" });
    expect(state.entities.find((e) => e.id === id)?.status).toBe("DECOMMISSIONED");
    expect(state.audit[0]?.action).toBe("decommission: Retired");
    expect(() => transition(state, id, "decommission", "User Admin")).toThrow();
    expect(() => transition(state, id, "deploy", "IT Admin")).toThrow();
  });
  it("counts only deployed Profile references and ignores terminal Profiles", () => {
    const state = seed();
    const guard = state.entities.find((e) => e.kind === "Guardrail")!;
    const profile = state.entities.find((e) => e.kind === "Profile")!;
    const withProfile = (patch: Partial<Entity>) => ({
      ...state,
      entities: state.entities.map((e) => e.id === profile.id ? { ...e, refs: [guard.id], ...patch } : e),
    });
    expect(profilesUsingGuardrail(withProfile({ deployed: 1, deployedRefs: [guard.id], status: "DRAFT" }), guard.id)).toHaveLength(1);
    expect(profilesUsingGuardrail(withProfile({ deployed: null, deployedRefs: [], status: "DRAFT" }), guard.id)).toEqual([]);
    expect(profilesUsingGuardrail(withProfile({ deployed: 1, deployedRefs: [guard.id], status: "DECOMMISSIONED" }), guard.id)).toEqual([]);
  });
});
