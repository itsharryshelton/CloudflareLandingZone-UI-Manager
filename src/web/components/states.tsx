import { useCallback, useEffect, useState } from "react";
import { describeFailure } from "../api";

export type Load<T> =
  | { state: "loading" }
  | { state: "error"; error: unknown }
  | { state: "ready"; data: T };

/** Runs `fn` on mount and whenever `reload` is called. Keeps showing old data while reloading. */
export function useLoad<T>(fn: () => Promise<T>, enabled = true): [Load<T>, () => Promise<void>, boolean] {
  const [load, setLoad] = useState<Load<T>>({ state: "loading" });
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setBusy(true);
    try {
      const data = await fn();
      setLoad({ state: "ready", data });
    } catch (error) {
      setLoad({ state: "error", error });
    } finally {
      setBusy(false);
    }
  }, [fn]);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);

  return [load, reload, busy];
}

export function Loading({ label }: { label: string }) {
  return (
    <p className="state state-loading" role="status">
      <span className="spinner" aria-hidden="true" />
      {label}
    </p>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { title, detail, expired } = describeFailure(error);
  return (
    <div className="state state-error" role="alert">
      <p className="state-title">{title}</p>
      <p>{detail}</p>
      {expired ? (
        <button type="button" className="btn" onClick={() => window.location.reload()}>
          Reload
        </button>
      ) : onRetry ? (
        <button type="button" className="btn" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
