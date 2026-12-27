import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Where a page's own header controls go, on the title line. Null outside Settings. */
export const SettingsHeaderSlotContext = createContext<HTMLElement | null>(null);

export type SettingsPageHeaderOverride = {
  icon?: ReactNode;
  title: string;
  badge?: string | null;
  subtitle?: string | null;
  subtitleNode?: ReactNode;
  backLabel?: string;
  onBack?: () => void;
};

export const SettingsPageHeaderContext = createContext<((next: SettingsPageHeaderOverride | null) => void) | null>(null);

/** Controls for the whole page, drawn on the title line. Outside Settings they stay in place. */
export function SettingsHeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(SettingsHeaderSlotContext);
  return slot ? createPortal(children, slot) : <>{children}</>;
}

/** Gives a sub-page one clean top in the shell header, and clears it on unmount. */
export function SettingsSubPageHeader({
  icon,
  iconKey,
  title,
  badge,
  subtitle,
  subtitleNode,
  backLabel,
  onBack,
  actions,
}: SettingsPageHeaderOverride & { iconKey?: string | null; actions?: ReactNode }) {
  const setHeader = useContext(SettingsPageHeaderContext);
  const iconRef = useRef(icon);
  iconRef.current = icon;
  const subtitleNodeRef = useRef(subtitleNode);
  subtitleNodeRef.current = subtitleNode;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const hasIcon = Boolean(icon);
  const hasSubtitleNode = Boolean(subtitleNode);
  const hasBack = Boolean(onBack);

  useLayoutEffect(() => {
    if (!setHeader) return undefined;
    setHeader({
      icon: iconRef.current,
      title,
      badge: badge ?? null,
      subtitle: subtitle ?? null,
      subtitleNode: hasSubtitleNode ? subtitleNodeRef.current : undefined,
      backLabel,
      onBack: hasBack ? () => onBackRef.current?.() : undefined,
    });
    return () => setHeader(null);
  }, [setHeader, title, badge, subtitle, hasSubtitleNode, backLabel, iconKey, hasIcon, hasBack]);

  return actions ? <SettingsHeaderActions>{actions}</SettingsHeaderActions> : null;
}
