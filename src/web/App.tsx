import { useCallback, useEffect, useMemo, useState } from "react";
import type { Me, Overview } from "../shared/api";
import { describeFailure, httpApi, type Api } from "./api";
import { AuditView } from "./components/AuditView";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { Header, type View } from "./components/Header";
import { MissingSection } from "./components/MissingSection";
import { ModulesTable, type Draft } from "./components/ModulesTable";
import { ErrorState, Loading, useLoad } from "./components/states";
import { TemplateCard } from "./components/TemplateCard";
import { createMockApi, isMockMode } from "./mock";

function viewFromHash(): View {
  return window.location.hash === "#audit" ? "audit" : "overview";
}

export function App() {
  const mock = useMemo(isMockMode, []);
  const api: Api = useMemo(() => (mock ? createMockApi() : httpApi), [mock]);

  const fetchMe = useCallback(() => api.me(), [api]);
  const [me, reloadMe] = useLoad<Me>(fetchMe);

  // Load the overview only once we know who the user is, so a 401/403 shows one message, not two.
  const fetchOverview = useCallback(() => api.overview(), [api]);
  const [overview, reloadOverview] = useLoad<Overview>(fetchOverview, me.state === "ready");

  const [view, setView] = useState<View>(viewFromHash);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const onHash = () => setView(viewFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function changeView(v: View) {
    window.location.hash = v === "audit" ? "audit" : "";
    setView(v);
  }

  async function refresh() {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await api.refresh();
      await reloadOverview();
    } catch (error) {
      setRefreshError(describeFailure(error).detail);
    } finally {
      setRefreshing(false);
    }
  }

  if (me.state === "loading") {
    return (
      <main className="page page-center">
        <Loading label="Checking your access…" />
      </main>
    );
  }
  if (me.state === "error") {
    return (
      <main className="page page-center">
        <ErrorState error={me.error} onRetry={() => void reloadMe()} />
      </main>
    );
  }

  const user = me.data;
  const isAdmin = user.role === "admin";
  const data = overview.state === "ready" ? overview.data : null;
  const activeView: View = isAdmin ? view : "overview";

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Header
        me={user}
        overview={data}
        view={activeView}
        onView={changeView}
        onRefresh={() => void refresh()}
        refreshing={refreshing}
        refreshError={refreshError}
        mock={mock}
      />
      <main id="main" className="page" tabIndex={-1}>
        {activeView === "audit" ? (
          <AuditView api={api} />
        ) : overview.state === "loading" ? (
          <Loading label="Reading your management repo…" />
        ) : overview.state === "error" ? (
          <ErrorState error={overview.error} onRetry={() => void reloadOverview()} />
        ) : (
          <>
            <TemplateCard template={overview.data.template} api={api} />
            <ModulesTable
              modules={overview.data.modules}
              isAdmin={isAdmin}
              onUpdate={setDrafts}
              selected={selected}
              onSelect={setSelected}
            />
            <MissingSection modules={overview.data.modules} latest={overview.data.template.latest} />
          </>
        )}
      </main>
      {drafts && drafts.length > 0 && data ? (
        <ConfirmDialog
          drafts={drafts}
          templateVersion={data.template.customerVersion}
          api={api}
          onClose={() => setDrafts(null)}
          onDone={() => setSelected(new Set())}
        />
      ) : null}
    </>
  );
}
