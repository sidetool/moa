import { forwardRef, useEffect, useId, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { cx } from "../../lib/format";
import { Spinner } from "./Feedback";

const popoverSupported = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";
const GAP = 6, EDGE = 12;

/**
 * A small menu that opens under its "…" button instead of a dialog. It sits in the top layer (manual popover),
 * so card rows that scroll or scale don't clip it, and a confirmation opened from an item keeps it underneath.
 * The caller owns `open`; Escape, Tab, a press outside or the remote's Back ask to close.
 */
export function ActionMenu({ label, menuLabel, open, onOpen, onClose, className, triggerProps, triggerRef, icon, children }: {
  label: string; menuLabel: string; open: boolean; onOpen: () => void; onClose: () => void; className?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  triggerProps?: ButtonHTMLAttributes<HTMLButtonElement> & Record<`data-${string}`, string | boolean | undefined>;
  icon: ReactNode; children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Open: place under the button (or above when there is no room) and move focus into the menu.
  useLayoutEffect(() => {
    const list = menu.current, button = trigger.current;
    if (!open || !list || !button) return;
    if (popoverSupported && !list.matches(":popover-open")) list.showPopover();
    const place = () => {
      const rect = button.getBoundingClientRect();
      // A button scrolled off screen takes its menu with it.
      if ((!rect.width && !rect.height) || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) { close.current(); return; }
      list.style.maxHeight = "";
      const width = list.offsetWidth, natural = list.offsetHeight;
      const below = innerHeight - rect.bottom - GAP - EDGE, above = rect.top - GAP - EDGE;
      // Prefer below; on short screens take the roomier side and scroll inside the menu.
      const down = below >= natural || below >= above;
      const height = Math.min(natural, Math.max(0, down ? below : above));
      if (height < natural) list.style.maxHeight = `${height}px`;
      list.style.top = `${down ? rect.bottom + GAP : rect.top - GAP - height}px`;
      list.style.left = `${Math.max(EDGE, Math.min(rect.right - width, innerWidth - width - EDGE))}px`;
    };
    place();
    // Also catches a carousel that slides the button out of its clipped track.
    const seen = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) close.current(); });
    seen.observe(button);
    // Content can grow while open (an error line); keep it within the room and the new line in view.
    const content = list.firstElementChild ? new ResizeObserver(() => {
      place();
      list.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
    }) : null;
    for (const child of list.children) content?.observe(child);
    const added = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) content?.observe(node);
      place();
      list.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
    });
    added.observe(list, { childList: true });
    list.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true });
    // The menu's own scrolling must not re-measure it.
    const follow = (event: Event) => { if (!list.contains(event.target as Node)) place(); };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", follow, true);
    return () => {
      seen.disconnect();
      content?.disconnect();
      added.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", follow, true);
      if (popoverSupported && list.matches(":popover-open")) list.hidePopover();
      // Keyboard and remote users continue from the button; a press elsewhere keeps its own focus.
      const active = document.activeElement;
      if ((!active || active === document.body || list.contains(active)) && button.isConnected) button.focus({ preventScroll: true });
    };
  }, [open]);

  // A press outside closes; a modal opened from an item (confirmation) is not "outside".
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return;
      if ((target as Element).closest?.("dialog[open]")) return;
      close.current();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", escape); };
  }, [open]);

  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const key = event.key;
    if (key === "Tab") { event.preventDefault(); onClose(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key) || !items.length) return;
    event.preventDefault();
    const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : (index + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };

  const list = <div ref={menu} id={id} role="menu" aria-label={menuLabel} className={cx("action-menu", !popoverSupported && "is-fallback")}
    popover={popoverSupported ? "manual" : undefined} onKeyDown={move}>{children}</div>;
  return <>
    <button {...triggerProps} ref={element => { trigger.current = element; if (triggerRef) triggerRef.current = element; }} type="button" className={cx("icon-btn", className)} aria-label={label} title="더 보기"
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => open ? onClose() : onOpen()}>{icon}</button>
    {open && (popoverSupported ? list : createPortal(list, document.body))}
  </>;
}

type ItemProps = { icon?: ReactNode; busy?: boolean; children: ReactNode; tone?: "danger" };

/** A menu choice. Busy keeps focus and blocks a second press (`aria-disabled`, not `disabled`). */
export const ActionMenuItem = forwardRef<HTMLButtonElement, ItemProps & { onSelect: () => void; disabled?: boolean }>(
  function ActionMenuItem({ icon, busy, disabled, tone, children, onSelect }, ref) {
    return <button ref={ref} type="button" role="menuitem" className={cx("action-menu-item", tone && `is-${tone}`)}
      aria-disabled={busy || disabled || undefined} aria-busy={busy || undefined} onClick={() => { if (!busy && !disabled) onSelect(); }}>
      {busy ? <Spinner size={16} /> : icon}<span>{children}</span>
    </button>;
  });

export function ActionMenuLink({ icon, to, children, onSelect }: { icon?: ReactNode; to: string; children: ReactNode; onSelect?: () => void }) {
  return <Link role="menuitem" className="action-menu-item" to={to} onClick={onSelect}>{icon}<span>{children}</span></Link>;
}

/** Names the items that follow, e.g. the season a bulk mark applies to. */
export function ActionMenuLabel({ children }: { children: ReactNode }) {
  return <p className="action-menu-label">{children}</p>;
}

/** A failure stays in the menu beside the choice that can be pressed again. */
export function ActionMenuNote({ children }: { children: ReactNode }) {
  return <p className="action-menu-note" role="alert">{children}</p>;
}
