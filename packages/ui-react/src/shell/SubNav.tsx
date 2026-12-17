import type { ReactNode } from 'react';
import { externalLinkProps } from './cross-app.js';
import type { HostApp } from './navigation.js';
import { useUiText } from '../i18n.js';
import { ShellIcon } from './icons.js';
import styles from './SubNav.module.css';

export interface SubNavItem {
  id: string;
  label: string;
  href: string;
  icon?: string;
  count?: number;
  /** #1158 U2: what the count means, read instead of the bare number (e.g. "2 callbacks due") */
  countLabel?: string;
  /** #1158 U2: `attention` for counts that ask for action now */
  countTone?: 'neutral' | 'attention';
  /** lives in the other host app → opens a new tab (ADR-026 item 3) */
  /** #1187 U7.1: shows the "opens another window" mark after the label */
  markExternal?: boolean;
  external?: boolean;
  /** #1158 the host app of an external item, for its named window */
  hostApp?: HostApp;
  /**
   * #658: navigate within the same app without loading a new page — plain left click only;
   * a click with ctrl/⌘/shift, a middle click or a new tab uses `href` as usual
   */
  onSelect?: () => void;
}

export interface SubNavSection {
  id: string;
  label?: string;
  items: readonly SubNavItem[];
}

export interface SubNavProps {
  /** app name, e.g. "Journeys", and the group name above the app name */
  title: string;
  eyebrow?: string;
  sections: readonly SubNavSection[];
  currentItemId?: string;
  /**
   * #1158 U2: the tier-2 menu of the v3 Workspace folds to icons — the host keeps the state (and remembers it);
   * not passed = the menu cannot fold, as in Console
   */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** #1158 U2: pinned to the bottom of the menu on every page — the agent status and the softphone */
  footer?: ReactNode;
}

/** sub-menu panel of the app in Console (look B: group name, leading icon, 36px rows) */
export function SubNav({
  title,
  eyebrow,
  sections,
  currentItemId,
  collapsed = false,
  onCollapsedChange,
  footer,
}: SubNavProps) {
  const t = useUiText();
  const foldable = onCollapsedChange !== undefined;
  return (
    <nav
      className={styles.subNav}
      aria-label={title}
      data-collapsed={foldable && collapsed ? 'true' : undefined}
    >
      <div className={styles.header}>
        <div className={styles.heading}>
          {eyebrow ? <span className={styles.eyebrow}>{eyebrow}</span> : null}
          <span className={styles.title}>{title}</span>
        </div>
        {foldable ? (
          <button
            type="button"
            className={styles.fold}
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? 'shell.expandMenu' : 'shell.collapseMenu')}
            title={t(collapsed ? 'shell.expandMenu' : 'shell.collapseMenu')}
            onClick={() => onCollapsedChange(!collapsed)}
          >
            <ShellIcon name={collapsed ? 'menu-expand' : 'menu-collapse'} />
          </button>
        ) : null}
      </div>
      {sections.map((section) => (
        <div key={section.id} className={styles.section}>
          {section.label ? <span className={styles.sectionLabel}>{section.label}</span> : null}
          <ul className={styles.list}>
            {section.items.map((item) => (
              <li key={item.id}>
                <a
                  className={styles.item}
                  href={item.href}
                  aria-current={item.id === currentItemId ? 'page' : undefined}
                  title={
                    foldable && collapsed
                      ? item.countLabel
                        ? `${item.label} · ${item.countLabel}`
                        : item.label
                      : undefined
                  }
                  onClick={(event) => {
                    if (
                      !item.onSelect ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    item.onSelect();
                  }}
                  {...(item.external ? externalLinkProps(item) : {})}
                >
                  <ShellIcon name={item.icon ?? 'fallback'} />
                  <span className={styles.itemLabel}>{item.label}</span>
                  {item.markExternal && !(foldable && collapsed) ? (
                    <ShellIcon name="external" size={14} />
                  ) : null}
                  {item.external ? (
                    <span className={styles.srOnly}>{t('shell.opensInNewTab')}</span>
                  ) : null}
                  {item.count !== undefined ? (
                    <span
                      className={styles.count}
                      data-tone={item.countTone}
                      aria-hidden={item.countLabel ? 'true' : undefined}
                    >
                      {item.count}
                    </span>
                  ) : null}
                  {item.countLabel ? (
                    <span className={styles.srOnly}>{item.countLabel}</span>
                  ) : null}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </nav>
  );
}
