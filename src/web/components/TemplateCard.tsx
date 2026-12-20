import { useState } from "react";
import type { ChangeCategory, TemplateDiff, TemplateDiffFile, TemplateStatus } from "../../shared/api";
import type { Api } from "../api";
import { DriftBadge, safeHref, Semver } from "./marks";
import { ErrorState, Loading, type Load } from "./states";

const CATEGORY_ORDER: ChangeCategory[] = ["workflow", "layer", "accounts", "script", "docs", "other"];

const CATEGORY_TEXT: Record<ChangeCategory, { title: string; hint: string }> = {
  workflow: { title: "Workflows", hint: ".github/workflows" },
  layer: { title: "Layers", hint: "deployment/layers" },
  accounts: { title: "Account settings", hint: ".tfvars under deployment/accounts" },
  script: { title: "Scripts", hint: "bootstrap and helper scripts" },
  docs: { title: "Docs", hint: "" },
  other: { title: "Other files", hint: "" },
};

const STATUS_TEXT: Record<TemplateDiffFile["status"], string> = {
  added: "Added",
  modified: "Changed",
  removed: "Removed",
  customised: "Edited in your copy",
};

function sourceText(t: TemplateStatus): string {
  if (t.source === "marker") return "Read from .cflz-template.json";
  if (t.source === "inferred") {
    const pct = t.confidence === undefined ? null : Math.round(t.confidence * 100);
    return pct === null ? "Inferred from matching files and pins" : `Inferred from matching files and pins, ${pct}% confidence`;
  }
  return "Couldn't be determined: no .cflz-template.json and no release matched closely";
}

export function TemplateCard({ template, api }: { template: TemplateStatus; api: Api }) {
  const [diff, setDiff] = useState<Load<TemplateDiff> | null>(null);

  async function loadDiff() {
    setDiff({ state: "loading" });
    try {
      setDiff({ state: "ready", data: await api.templateDiff() });
    } catch (error) {
      setDiff({ state: "error", error });
    }
  }

  const behind = template.drift !== "current" && template.drift !== "ahead";

  return (
    <section className="template" aria-labelledby="template-h">
      <h2 id="template-h">Template</h2>

      <div className="template-versions">
        <div className="tv">
          <p className="tv-label">Your copy</p>
          <p className="tv-version">
            {template.customerVersion ? (
              <Semver version={template.customerVersion} compare={template.latest} level={template.drift} />
            ) : (
              <span className="tv-unknown">Unknown</span>
            )}
          </p>
          <p className="tv-source" data-source={template.source}>
            {sourceText(template)}
          </p>
        </div>

        <div className="tv-gap" aria-hidden="true">
          <span className="tv-line" data-level={template.drift} />
        </div>

        <div className="tv">
          <p className="tv-label">Latest release</p>
          <p className="tv-version">
            <Semver version={template.latest} />
          </p>
          <p className="tv-source">CloudflareLandingZone/cflz-management</p>
        </div>

        <div className="tv-status">
          <DriftBadge level={template.drift} against="against the latest template" />
          {safeHref(template.compareUrl) ? (
            <a href={safeHref(template.compareUrl)} target="_blank" rel="noreferrer">
              Compare on GitHub
            </a>
          ) : null}
        </div>
      </div>

      {behind || template.drift === "unknown" ? (
        <details
          className="upgrade"
          onToggle={(e) => {
            if (e.currentTarget.open && (diff === null || diff.state === "error")) void loadDiff();
          }}
        >
          <summary>What an upgrade changes</summary>
          <div className="upgrade-body">
            <p className="note">
              Template upgrades are done by hand in this version: merge the upstream release into your repo in a branch
              and review it like any other change. This page shows what would move.
            </p>
            {diff === null || diff.state === "loading" ? <Loading label="Comparing your copy with the latest template…" /> : null}
            {diff?.state === "error" ? <ErrorState error={diff.error} onRetry={() => void loadDiff()} /> : null}
            {diff?.state === "ready" ? <DiffView diff={diff.data} /> : null}
          </div>
        </details>
      ) : null}
    </section>
  );
}

function DiffView({ diff }: { diff: TemplateDiff }) {
  if (diff.files.length === 0) {
    return <p className="empty">No template-owned files differ from {diff.to}.</p>;
  }
  const groups = CATEGORY_ORDER.map((c) => ({ c, files: diff.files.filter((f) => f.category === c) })).filter(
    (g) => g.files.length > 0,
  );
  return (
    <>
      {diff.touchesWorkflows ? (
        <div className="callout" role="note">
          <p className="callout-title">This upgrade changes GitHub workflows</p>
          <p>
            Files under <code>.github/workflows</code> change. This app's GitHub App has no permission to write workflows,
            so apply this upgrade by hand and have someone who owns your pipelines review it.
          </p>
        </div>
      ) : null}
      <p className="diff-summary">
        {diff.files.length} {diff.files.length === 1 ? "file" : "files"} differ between your copy
        {diff.from ? ` (${diff.from})` : ""} and {diff.to}.
        {diff.files.some((f) => f.status === "customised")
          ? " Files marked “Edited in your copy” were changed locally; merge them with care."
          : ""}
      </p>
      <div className="diff-groups">
        {groups.map(({ c, files }) => (
          <section key={c} className="diff-group" aria-labelledby={`diff-${c}`}>
            <h3 id={`diff-${c}`}>
              {CATEGORY_TEXT[c].title} <span className="count">{files.length}</span>
            </h3>
            {CATEGORY_TEXT[c].hint ? <p className="diff-hint">{CATEGORY_TEXT[c].hint}</p> : null}
            <ul>
              {files.map((f) => (
                <li key={f.path}>
                  <span className="file-status" data-status={f.status}>
                    {STATUS_TEXT[f.status]}
                  </span>
                  <code className="path">{f.path}</code>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}
