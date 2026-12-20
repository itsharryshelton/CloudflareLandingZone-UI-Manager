import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { UpdateTarget } from "../../shared/api";
import { driftText } from "./marks";

export function targetLabel(t: UpdateTarget): string {
  return t.kind === "template" ? "Recommended (template)" : "Newer upstream: ahead of template";
}

/**
 * Menu button for one module's update targets. The menu is a popover so the table's
 * scroll container can't clip it; it is positioned under the button when opened.
 */
export function UpdateMenu({
  module,
  targets,
  onPick,
}: {
  module: string;
  targets: UpdateTarget[];
  onPick: (t: UpdateTarget) => void;
}) {
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Light dismiss closes the popover on pointerdown, before the button's click; remember that.
  const closedByPress = useRef(false);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const onToggle = (e: Event) => {
      const isOpen = (e as ToggleEvent).newState === "open";
      setOpen(isOpen);
      if (isOpen) {
        menu.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
      } else if (menu.contains(document.activeElement) || document.activeElement === document.body) {
        buttonRef.current?.focus();
      }
    };
    menu.addEventListener("toggle", onToggle);
    return () => menu.removeEventListener("toggle", onToggle);
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = () => menuRef.current?.hidePopover();
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  function show() {
    const menu = menuRef.current;
    const btn = buttonRef.current;
    if (!menu || !btn) return;
    if (closedByPress.current) {
      closedByPress.current = false;
      return;
    }
    if (menu.matches(":popover-open")) {
      menu.hidePopover();
      return;
    }
    const r = btn.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    // Right-align with the button, but keep inside the viewport.
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    menu.showPopover();
  }

  function onMenuKey(e: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Tab") menuRef.current?.hidePopover();
    if (next !== null) {
      e.preventDefault();
      items[next]?.focus();
    }
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-small"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onPointerDown={() => {
          closedByPress.current = menuRef.current?.matches(":popover-open") ?? false;
        }}
        onClick={show}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            show();
          }
        }}
      >
        Update <span className="visually-hidden">{module}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      <div ref={menuRef} id={id} popover="auto" role="menu" aria-label={`Update ${module} to`} className="menu" onKeyDown={onMenuKey}>
        {targets.map((t) => (
          <button
            key={`${t.kind}-${t.version}`}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            data-kind={t.kind}
            onClick={() => {
              menuRef.current?.hidePopover();
              onPick(t);
            }}
          >
            <span className="menu-version">{t.version}</span>
            <span className="menu-kind">{targetLabel(t)}</span>
            <span className="menu-level">{driftText(t.level).replace(" behind", " bump")}</span>
          </button>
        ))}
      </div>
    </>
  );
}
