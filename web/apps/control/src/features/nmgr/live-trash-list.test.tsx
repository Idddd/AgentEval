/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { emptyFilters, LiveRecordList } from "./live-record-list";
import { seed, type Entity } from "./model";
import { PurgeDialog } from "./retirement-dialog";

afterEach(cleanup);

const guard = seed().entities.find(item => item.kind === "Guardrail")!;
function backup(id: string, canManageTrash = true): Entity {
  return { ...guard, id, name: id, description: "", status: "CANCELED", canManageTrash };
}
function list(items: Entity[]) {
  return {
    items, kind: "Guardrail" as const, view: "repository" as const, role: "User" as const,
    filters: { ...emptyFilters, scope: "trash" }, onFilters: vi.fn(),
    onOpen: vi.fn(), onCreate: vi.fn(), onPurge: vi.fn(), onPurgeBatch: vi.fn(),
    renderStatus: (item: Entity) => item.status, renderBackend: () => null, taskFor: () => "",
  };
}

it("only offers single-backup confirmation in Trash for authorized rows", () => {
  const props = list([backup("owned"), backup("other", false)]);
  const { rerender } = render(<LiveRecordList {...props} />);
  const remove = screen.getByRole("button", { name: "Delete owned permanently" });
  expect(remove.getAttribute("aria-haspopup")).toBe("dialog");
  expect(screen.queryByRole("button", { name: "Delete other permanently" })).toBeNull();
  fireEvent.click(remove);
  expect(props.onPurge).toHaveBeenCalledWith(props.items[0]);
  expect(props.onPurgeBatch).not.toHaveBeenCalled();
  expect(props.onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "View other" }));
  expect(props.onOpen).toHaveBeenCalledWith("other");
  rerender(<LiveRecordList {...props} filters={emptyFilters} />);
  expect(screen.queryByRole("button", { name: "View owned" })).toBeNull();
  expect(screen.queryByRole("button", { name: /permanently|Empty trash/ })).toBeNull();
  rerender(<LiveRecordList {...props} items={[{ ...backup("owned"), status: "DRAFT" }]} filters={emptyFilters} />);
  expect(screen.getByRole("button", { name: "View owned" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /permanently|Empty trash/ })).toBeNull();
});

it("excludes imported records from Trash and permanent deletion even with a terminal status", () => {
  const owned = backup("owned");
  const props = list([owned, { ...backup("missing"), imported: {
    remoteId: "missing", available: false, checkedAt: "2026-12-18", policyBindings: [],
  } }]);
  render(<LiveRecordList {...props} />);
  expect(screen.queryByText("missing")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Empty trash (1)" }));
  expect(props.onPurgeBatch).toHaveBeenCalledWith([owned]);
});

it("offers only matching backups across pages and excludes other owners", () => {
  const matches = Array.from({ length: 12 }, (_, i) => backup("match-" + i));
  const props = list([...matches, backup("match-unowned", false), backup("unrelated")]);
  const { rerender } = render(<LiveRecordList {...props} />);
  expect(screen.getByRole("button", { name: "Empty trash (13)" })).toBeTruthy();
  rerender(<LiveRecordList {...props} filters={{ ...props.filters, search: "match-", page: 2 }} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete matching backups (12)" }));
  expect(props.onPurgeBatch).toHaveBeenCalledWith(matches);
  rerender(<LiveRecordList {...props} filters={{ ...props.filters, date: "20/" }} />);
  expect(screen.queryByRole("button", { name: /Delete matching|Empty trash/ })).toBeNull();
  rerender(<LiveRecordList {...props} filters={{ ...props.filters, search: "unowned" }} />);
  expect(screen.queryByRole("button", { name: /Delete matching|Empty trash/ })).toBeNull();
});

it("caps each reviewed batch at 500 backups", () => {
  const props = list(Array.from({ length: 501 }, (_, i) => backup("item-" + i)));
  render(<LiveRecordList {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete first 500 backups" }));
  expect(props.onPurgeBatch).toHaveBeenCalledWith(props.items.slice(0, 500));
});

it("distinguishes deleting a local backup from deleting F5 resources", () => {
  const item = { ...backup("legacy-rule"), provider: "F5" as const, version: 2,
    cleanup: { f5: 0, nemo: 0, unverified: true, busy: false, partial: false } };
  const onDismiss = vi.fn(), onConfirm = vi.fn();
  render(<PurgeDialog review={{ items: [item], revision: 1 }} busy={false} onDismiss={onDismiss} onConfirm={onConfirm} />);
  expect(screen.getByRole("alertdialog", { name: "Delete backup permanently?" })).toBeTruthy();
  expect(screen.getByText("F5 and NeMo resources will be kept")).toBeTruthy();
  expect(screen.getByText("F5 · v2")).toBeTruthy();
  expect(screen.getByText("ID · legacy-rule")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Delete backup only" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep backup" }));
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();
});
