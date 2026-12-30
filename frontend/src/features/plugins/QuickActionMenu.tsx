import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PluginInfo } from '../../api/types';

interface QuickActionMenuProps {
  plugin: PluginInfo | null;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  onSelectAction: (plugin: PluginInfo, actionId: string) => void;
}

const ROW_HEIGHT = 36;
const MAX_VISIBLE_ROWS = 5;
const MAX_MENU_HEIGHT = ROW_HEIGHT * MAX_VISIBLE_ROWS + 2;

export function QuickActionMenu({
  plugin,
  anchorEl,
  onClose,
  onSelectAction,
}: QuickActionMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({
    left: 0,
    top: 0,
    minWidth: 260,
    maxWidth: 420,
    maxHeight: MAX_MENU_HEIGHT,
  });

  const actionCount = plugin?.actions?.length || 0;

  const updatePos = useCallback(() => {
    if (!anchorEl) return;
    const viewportW = document.documentElement.clientWidth;
    const viewportH = document.documentElement.clientHeight;
    const viewportMaxW = Math.max(120, viewportW - 20);
    const rect = anchorEl.getBoundingClientRect();
    const minWidth = Math.min(Math.max(rect.width, 260), viewportMaxW);
    const maxWidth = Math.min(420, viewportMaxW);
    const estW = Math.min(menuRef.current?.offsetWidth || minWidth, viewportMaxW);
    const naturalH = actionCount > 0 ? actionCount * ROW_HEIGHT + 2 : ROW_HEIGHT + 2;
    const desiredH = Math.min(naturalH, MAX_MENU_HEIGHT);
    const left = Math.max(10, Math.min(rect.left, viewportW - estW - 10));
    const spaceBelow = viewportH - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < desiredH && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove - 4 : spaceBelow;
    const maxHeight = Math.max(ROW_HEIGHT + 2, Math.min(MAX_MENU_HEIGHT, available));
    const renderedH = Math.min(desiredH, maxHeight);
    const top = openUp
      ? Math.max(10, rect.top - renderedH - 4)
      : Math.min(viewportH - renderedH - 10, rect.bottom + 4);
    setPos({
      left: Math.round(left),
      top: Math.round(top),
      minWidth: Math.round(minWidth),
      maxWidth: Math.round(maxWidth),
      maxHeight: Math.round(maxHeight),
    });
  }, [anchorEl, actionCount]);

  useLayoutEffect(() => {
    if (!plugin || !anchorEl) return;
    updatePos();
    const id = requestAnimationFrame(updatePos);
    return () => cancelAnimationFrame(id);
  }, [plugin, anchorEl, updatePos]);

  useEffect(() => {
    if (!plugin || !anchorEl) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || anchorEl.contains(target)) return;
      onClose();
    };
    const onScroll = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target && menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const lastWidth = document.documentElement.clientWidth;
    const onResize = () => {
      if (document.documentElement.clientWidth !== lastWidth) onClose();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('scroll', onScroll, { capture: true });
      document.removeEventListener('keydown', onKey);
    };
  }, [plugin, anchorEl, onClose]);

  if (!plugin || !anchorEl) return null;

  const actions = plugin.actions || [];

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{
        left: pos.left,
        top: pos.top,
        minWidth: pos.minWidth,
        maxWidth: pos.maxWidth,
        maxHeight: pos.maxHeight,
      }}
      className="ef-anim-pop fixed z-[320] overflow-y-auto overscroll-contain bg-[var(--surface)] border border-[var(--accent-ui)] shadow-[0_12px_32px_rgba(0,0,0,0.5)] flex flex-col"
    >
      {actions.map((act, actIdx) => {
        const cmdText = `${plugin.command_prefix} ${act.id}${act.arg_hint ? ` ${act.arg_hint}` : ''}`;
        return (
          <button
            key={`${act.id}-${actIdx}`}
            type="button"
            role="menuitem"
            onClick={e => {
              e.stopPropagation();
              onClose();
              onSelectAction(plugin, act.id);
            }}
            className="ef-pressable w-full h-[36px] border-0 border-b border-[var(--border)] last:border-b-0 bg-transparent hover:bg-[var(--surface-2)] px-3 text-left cursor-pointer flex items-center justify-between gap-4 whitespace-nowrap shrink-0 group"
          >
            <span className="text-[12.5px] font-bold text-[var(--text)] group-hover:text-[var(--accent-tag-fg)] shrink-0">
              {act.label}
            </span>
            <span className="ef-mono min-w-0 text-[11px] text-[var(--text-3)] truncate">
              {cmdText}
            </span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
