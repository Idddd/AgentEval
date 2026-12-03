import { useEffect, useState } from "react";
import { runtimeRequest } from "@/lib/runtime-request";

export function useLiveDashboardRead<T>(path: string, headers: HeadersInit, refresh: number, paused = false) {
  const [result, setResult] = useState<{ path: string; headers: HeadersInit; refresh: number; data?: T; error?: string }>();
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    let reading = false;
    async function read() {
      if (reading || controller.signal.aborted) return;
      reading = true;
      try {
        const data = await runtimeRequest<T>(path, { headers, cache: "no-store", signal: controller.signal });
        if (!controller.signal.aborted) setResult({ path, headers, refresh, data });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ path, headers, refresh, error: error instanceof Error ? error.message : "Read failed." });
      } finally {
        reading = false;
      }
    }
    const refreshVisible = () => { if (document.visibilityState !== "hidden") void read(); };
    void read();
    const timer = window.setInterval(refreshVisible, 30_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [path, headers, refresh, paused]);
  return result?.path === path && result.headers === headers && result.refresh === refresh ? result : undefined;
}
