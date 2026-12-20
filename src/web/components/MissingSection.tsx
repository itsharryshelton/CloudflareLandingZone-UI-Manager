import type { ReactNode } from "react";
import type { ModuleStatus, Presence } from "../../shared/api";
import { presenceText } from "./marks";

type Gap = Exclude<Presence, "present">;

const ORDER: Gap[] = ["missing-layer", "missing-module", "not-enabled", "not-in-template"];

const INTRO: Record<Gap, string> = {
  "missing-layer": "The latest template has a layer your repo doesn't.",
  "missing-module": "The layer is in your repo, but it doesn't call this module the way the latest template does.",
  "not-enabled": "Your repo calls the module, but no account runs its layer yet.",
  "not-in-template": "Your repo calls a module the latest template no longer uses.",
};

function steps(gap: Gap, layer: string, latest: string): ReactNode[] {
  const L = <code>{layer}</code>;
  switch (gap) {
    case "missing-layer":
      return [
        <>Take the template upgrade to {latest} (see Template above). It adds <code>deployment/layers/{layer}</code>.</>,
        <>For each account that should run it, add <code>deployment/accounts/&lt;account&gt;[/&lt;env&gt;]/{layer}.tfvars</code>.</>,
        <>Create the <code>&lt;account&gt;-{layer}-apply</code> environment and its scoped API token with the bootstrap scripts.</>,
        <>Add any <code>TF_VAR_</code> secrets the layer needs to that environment.</>,
        <>Merge, then check the plan before approving the apply.</>,
      ];
    case "missing-module":
      return [
        <>Compare <code>deployment/layers/{layer}</code> with the same folder in template {latest}, using the compare link above.</>,
        <>Take the template upgrade, or copy the module block and its variables into your {L} layer by hand.</>,
        <>Add the new variables to each account's <code>{layer}.tfvars</code>.</>,
        <>Open a pull request and check the plan before approving the apply.</>,
      ];
    case "not-enabled":
      return [
        <>Add <code>deployment/accounts/&lt;account&gt;[/&lt;env&gt;]/{layer}.tfvars</code> for each account that should run the {L} layer.</>,
        <>Create the <code>&lt;account&gt;-{layer}-apply</code> environment and its scoped API token with the bootstrap scripts.</>,
        <>Add any <code>TF_VAR_</code> secrets the layer needs to that environment.</>,
        <>Merge, then check the plan before approving the apply.</>,
      ];
    case "not-in-template":
      return [
        <>Open the template compare link above and find what replaced this module.</>,
        <>Plan the move in a branch. Resources may need <code>moved</code> blocks or state moves to avoid being recreated.</>,
        <>Remove the call from the {L} layer once nothing depends on it.</>,
      ];
  }
}

export function MissingSection({ modules, latest }: { modules: ModuleStatus[]; latest: string }) {
  const gaps = modules.filter((m): m is ModuleStatus & { presence: Gap } => m.presence !== "present");
  return (
    <section className="missing" aria-labelledby="missing-h">
      <div className="section-head">
        <h2 id="missing-h">Not deployed</h2>
        <p className="section-sub">
          Modules that are in the template but not running here, or the other way round. These need changes by hand.
        </p>
      </div>
      {gaps.length === 0 ? (
        <p className="empty">Every module in the latest template is called and enabled in at least one account.</p>
      ) : (
        ORDER.map((gap) => {
          const items = gaps.filter((m) => m.presence === gap);
          if (items.length === 0) return null;
          return (
            <div key={gap} className="gap-group">
              <h3>
                {presenceText(gap)} <span className="count">{items.length}</span>
              </h3>
              <p className="gap-intro">{INTRO[gap]}</p>
              <ul className="gap-list">
                {items.map((m) => {
                  const layer = m.layers[0] ?? "<layer>";
                  return (
                    <li key={m.module} className="gap">
                      <p className="gap-title">
                        <code className="module-name">{m.module}</code>
                        <span className="gap-layer">
                          {m.layers.length > 1 ? "layers" : "layer"} {m.layers.join(", ") || "unknown"}
                        </span>
                      </p>
                      {m.description ? <p className="module-desc">{m.description}</p> : null}
                      <ol className="checklist">
                        {steps(gap, layer, latest).map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ol>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })
      )}
    </section>
  );
}
