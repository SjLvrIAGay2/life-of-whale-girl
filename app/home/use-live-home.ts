import { routes } from "../../config/routes.ts";
import { numbers } from "../../config/numbers";
import { useEffect, useRef, useState } from "react";
import type { PublicHome } from "../../content/initial";
import { fetchPublicPage } from "../../lib/fetch-public-page";

export function useLiveHome(initial: PublicHome, page: string, search: string, live: boolean, renderedAt?: number) {
  const [home, setHome] = useState(initial),
    [now, setNow] = useState(() => renderedAt ?? Date.now());
  const latest = useRef(initial);
  const refreshMs = numbers.read(home.config).refreshMs;
  useEffect(() => {
    setNow(Date.now());
    if (page === "preview") return;
    const ctl = new AbortController();
    let loading = false, requested = false;
    async function refresh() {
      if (ctl.signal.aborted || document.hidden) return;
      setNow(Date.now());
      if (loading) {
        requested = true;
        return;
      }
      loading = true;
      do {
        requested = false;
        try {
          const data = await fetchPublicPage(new URLSearchParams(search), ctl.signal);
          if (ctl.signal.aborted) return;
          const previous = latest.current;
          if (data.revision > previous.revision ||
              (data.revision === previous.revision && (data.syncedAt ?? 0) >= (previous.syncedAt ?? 0))) {
            latest.current = data;
            setHome(data);
          }
        } catch {
          // Keep the last public copy while the clock continues to age it.
        }
      } while (requested && !ctl.signal.aborted && !document.hidden);
      loading = false;
    }
    let timer: ReturnType<typeof setTimeout>;
    function scheduleRefresh() {
      timer = setTimeout(() => {
        void refresh();
        scheduleRefresh();
      }, refreshMs - Date.now() % refreshMs);
    }
    scheduleRefresh();
    // A publication or withdrawal can change the public projection without a new actor turn.
    const stream = live && typeof EventSource !== "undefined"
      ? new EventSource(routes.revisions + "?since=" + (latest.current.syncedAt ?? 0)) : null;
    if (stream) stream.onmessage = message => {
      if (Number(message.data) >= latest.current.revision) void refresh();
    };
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      ctl.abort();
      stream?.close();
      window.removeEventListener("online", refresh);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [page, search, live, refreshMs]);
  return { home, now };
}
