import { useEffect, useRef, useState } from "react";
import type { UpdateResult } from "../../shared/api";
import { describeFailure, type Api } from "../api";
import type { Draft } from "./ModulesTable";
import { targetLabel } from "./UpdateMenu";
import { safeHref } from "./marks";

type Phase = { kind: "confirm" } | { kind: "sending" } | { kind: "done"; result: UpdateResult } | { kind: "error"; error: unknown };

/**
 * Native modal dialog: focus is trapped and Escape closes it, both by the browser.
 * Rendered only while there are drafts to confirm.
 */
export function ConfirmDialog({
  drafts: initial,
  templateVersion,
  api,
  onClose,
  onDone,
}: {
  drafts: Draft[];
  templateVersion: string | null;
  api: Api;
  onClose: () => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [drafts, setDrafts] = useState(initial);
  const [phase, setPhase] = useState<Phase>({ kind: "confirm" });

  useEffect(() => {
    const d = ref.current;
    // No close() on cleanup: removing the element ends the modal, and a close event would fire onClose twice under StrictMode.
    if (d && !d.open) d.showModal();
  }, []);

  async function send() {
    setPhase({ kind: "sending" });
    try {
      const result = await api.updates({ items: drafts.map((d) => ({ module: d.module, targetVersion: d.chosen })) });
      setPhase({ kind: "done", result });
      onDone();
    } catch (error) {
      setPhase({ kind: "error", error });
    }
  }

  const sending = phase.kind === "sending";
  const n = drafts.length;
  const title =
    phase.kind === "done"
      ? phase.result.reused
        ? "Pull request already open"
        : "Pull request opened"
      : n === 1
        ? `Update ${drafts[0]?.module}`
        : `Update ${n} modules`;

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="confirm-h"
      onCancel={(e) => {
        if (sending) e.preventDefault();
      }}
      onClose={onClose}
    >
      <h2 id="confirm-h">{title}</h2>

      {phase.kind === "done" ? (
        <Done result={phase.result} />
      ) : (
        <>
          <p>This opens one pull request on your management repo that changes these pins:</p>
          <table className="changes">
            <thead>
              <tr>
                <th scope="col">Module</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
              </tr>
            </thead>
            <tbody>
              {drafts.map((d, i) => (
                <tr key={d.module}>
                  <th scope="row">
                    <code>{d.module}</code>
                  </th>
                  <td className="from">{d.from.join(", ")}</td>
                  <td>
                    {d.targets.length > 1 ? (
                      <label>
                        <span className="visually-hidden">Target version for {d.module}</span>
                        <select
                          value={d.chosen}
                          disabled={sending}
                          onChange={(e) =>
                            setDrafts(drafts.map((x, j) => (j === i ? { ...x, chosen: e.target.value } : x)))
                          }
                        >
                          {d.targets.map((t) => (
                            <option key={t.version} value={t.version}>
                              {t.version}, {targetLabel(t)}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <span className="to">
                        {d.chosen}
                        <span className="to-kind">{d.targets[0] ? targetLabel(d.targets[0]) : ""}</span>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <p className="note">
            Until your next template upgrade, these pins differ from the template your copy came from
            {templateVersion ? ` (${templateVersion})` : ""}. The pull request says so, and its commit carries{" "}
            <code>#patch</code> so merging tags a patch release of your repo.
          </p>

          {phase.kind === "error" ? (
            <div className="state state-error" role="alert">
              <p className="state-title">{describeFailure(phase.error).title}</p>
              <p>{describeFailure(phase.error).detail}</p>
            </div>
          ) : null}
        </>
      )}

      <div className="dialog-actions">
        {phase.kind === "done" ? (
          <button type="button" className="btn btn-primary" onClick={() => ref.current?.close()} autoFocus>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="btn" onClick={() => ref.current?.close()} disabled={sending}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={sending} aria-busy={sending}>
              {sending ? "Opening pull request…" : "Open pull request"}
            </button>
          </>
        )}
      </div>
    </dialog>
  );
}

function Done({ result }: { result: UpdateResult }) {
  return (
    <div className="done" role="status">
      <p>
        {result.reused
          ? "An open pull request already makes this change, so no new one was created."
          : "The pull request is ready for review in GitHub."}
      </p>
      <p className="pr-link">
        <a href={safeHref(result.prUrl)} target="_blank" rel="noreferrer">
          Pull request #{result.prNumber}
        </a>{" "}
        on branch <code>{result.branch}</code>
      </p>
      {result.changedFiles.length ? (
        <>
          <p className="muted">Files changed</p>
          <ul className="files">
            {result.changedFiles.map((f) => (
              <li key={f}>
                <code className="path">{f}</code>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
