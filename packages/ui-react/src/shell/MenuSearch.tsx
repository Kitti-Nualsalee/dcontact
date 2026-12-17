import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Button as AriaButton,
  Dialog as AriaDialog,
  Heading,
  Modal,
  ModalOverlay,
} from 'react-aria-components';
import { useUiText } from '../i18n.js';
import { externalLinkProps } from './cross-app.js';
import { ShellIcon } from './icons.js';
import { filterMenu, type MenuSearchItem } from './menu-search.js';
import styles from './MenuSearch.module.css';

export interface MenuSearchProps {
  items: readonly MenuSearchItem[];
}

/** ⌘K on Apple keyboards, where Ctrl+K deletes to the end of the line in a text field; Ctrl K elsewhere */
const isApple = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');

/** the keyboard continues on the page the search opened */
function focusNewPage() {
  // after React Aria gives the focus back: the element that had it may be on the page that was just hidden
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const main = document.getElementById('dc-main');
      const focused = document.activeElement;
      if (!main || main.closest('[aria-hidden="true"], [inert]')) return;
      // the new page placed it itself, or asks a question first
      if (main.contains(focused) || focused?.closest('[role="dialog"], [role="alertdialog"]'))
        return;
      main.focus();
    }),
  );
}

/** #1187 U7.2: opens any menu entry from the keyboard; the list is what the server lets this user see */
export function MenuSearch({ items }: MenuSearchProps) {
  const t = useUiText();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const apple = isApple();
  const shortcut = apple ? '⌘K' : 'Ctrl K';
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== 'k' ||
        event.defaultPrevented ||
        event.shiftKey ||
        event.altKey ||
        event.metaKey !== apple ||
        event.ctrlKey === apple
      )
        return;
      // always ours: the browser would move the focus to its address bar
      event.preventDefault();
      // another dialog is open and hides the page: its question comes first
      if (button.current?.closest('[aria-hidden="true"], [inert]')) return;
      if (!event.repeat) setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [apple]);
  return (
    <>
      {/* React Aria's button takes no title; on a narrow bar only the icon is left */}
      <span className={styles.tooltip} title={`${t('menuSearch.open')} (${shortcut})`}>
        <AriaButton
          ref={button}
          className={styles.trigger}
          aria-label={t('menuSearch.open')}
          aria-haspopup="dialog"
          aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}
          onPress={() => setOpen(true)}
        >
          <ShellIcon name="search" size={16} />
          <span className={styles.triggerLabel}>{t('menuSearch.open')}</span>
          <kbd className={styles.shortcut} aria-hidden="true">
            {shortcut}
          </kbd>
        </AriaButton>
      </span>
      <ModalOverlay
        data-menu-search
        isOpen={open}
        onOpenChange={setOpen}
        isDismissable
        className={styles.overlay}
      >
        <Modal className={styles.modal}>
          <AriaDialog className={styles.dialog}>
            <Heading slot="title" className={styles.srOnly}>
              {t('menuSearch.title')}
            </Heading>
            <SearchList items={items} onClose={() => setOpen(false)} />
          </AriaDialog>
        </Modal>
      </ModalOverlay>
    </>
  );
}

function SearchList({ items, onClose }: MenuSearchProps & { onClose: () => void }) {
  const t = useUiText();
  const id = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const found = useMemo(() => filterMenu(items, query), [items, query]);
  const at = Math.min(active, found.length - 1);
  const option = (index: number) => `${id}-option-${index}`;
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, found]);
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter also ends an input-method composition; that one is not a choice
    if (event.nativeEvent.isComposing || found.length === 0) return;
    const next = {
      ArrowDown: (at + 1) % found.length,
      ArrowUp: (at - 1 + found.length) % found.length,
    }[event.key];
    if (next !== undefined) setActive(next);
    // a real click, so a link to the other app goes to its one window like every other link
    else if (event.key === 'Enter')
      list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.click();
    else return;
    event.preventDefault();
  };
  return (
    <>
      <div className={styles.field}>
        <ShellIcon name="search" size={20} />
        <input
          autoFocus
          className={styles.input}
          role="combobox"
          aria-label={t('menuSearch.title')}
          aria-expanded={found.length > 0}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={found.length > 0 ? option(at) : undefined}
          placeholder={t('menuSearch.placeholder')}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div
        ref={list}
        id={`${id}-list`}
        role="listbox"
        aria-label={t('menuSearch.results')}
        className={styles.list}
      >
        {found.map((item, index) => (
          <a
            key={item.id}
            id={option(index)}
            role="option"
            aria-selected={index === at}
            tabIndex={-1}
            className={styles.option}
            href={item.href}
            onMouseMove={() => index !== at && setActive(index)}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              if (item.onSelect) {
                event.preventDefault();
                item.onSelect();
              }
              onClose();
              if (item.onSelect) focusNewPage();
            }}
            {...(item.external
              ? externalLinkProps({
                  href: item.href,
                  ...(item.hostApp ? { hostApp: item.hostApp } : {}),
                })
              : {})}
          >
            <ShellIcon name={item.icon ?? 'fallback'} />
            <span className={styles.optionLabel}>{item.label}</span>
            {item.context ? <span className={styles.context}>{item.context}</span> : null}
            {item.external ? (
              <>
                <ShellIcon name="external" size={14} />
                <span className={styles.srOnly}>{t('shell.opensInNewTab')}</span>
              </>
            ) : null}
          </a>
        ))}
      </div>
      <p className={found.length === 0 ? styles.empty : styles.srOnly} role="status">
        {found.length === 0
          ? t('menuSearch.noMatch')
          : query.trim()
            ? t('menuSearch.count', { count: found.length })
            : ''}
      </p>
      <p className={styles.hint} aria-hidden="true">
        {t('menuSearch.hint')}
      </p>
    </>
  );
}
