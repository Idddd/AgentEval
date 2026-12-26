import type { ReactNode } from "react";
import { Sheet, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { ResizableSheetContent } from "./resizable-sheet";
import type { Entity } from "./model";
import { evaluationAction } from "./evaluation-records";

export function EvaluationSheet({ item, onClose, children }: {
  item: Entity; onClose: () => void; children: ReactNode;
}) {
  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
    <ResizableSheetContent className="nm-app nm-drawer nm-live-evaluate gap-0 bg-white" storageKey="nmgr-evaluation-width" defaultWidth={760}>
      <header className="shrink-0 border-b px-5 py-4 pr-12">
        <SheetTitle className="font-sans text-lg font-semibold">{evaluationAction(item)} {item.kind}</SheetTitle>
        <SheetDescription>{item.name} · {item.evaluationProviders?.join(" / ") ?? item.provider ?? "NeMo"} · v{item.version}</SheetDescription>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
    </ResizableSheetContent>
  </Sheet>;
}
