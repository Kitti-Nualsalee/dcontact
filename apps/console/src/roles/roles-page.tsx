/**
 * #1323: People › Roles and permissions — read only. The API builds the table from the rules it enforces, so nothing
 * about who may do what is written here; this page only names it.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { useShellTokens } from '../shell/tokens.js';
import { RolesApiError, groupCapabilities, type RolesApi, type RolesView } from './api.js';
import './roles.css';

type Failure = 'SIGNED_OUT' | 'FORBIDDEN' | 'UNAVAILABLE' | 'UNKNOWN';
/** what the API sends at run time cannot be checked against the catalog type */
type LooseText = (key: string, options?: Record<string, unknown>) => string;

function failureOf(error: unknown): Failure {
  if (!(error instanceof RolesApiError)) return 'UNKNOWN';
  if (error.status === 401) return 'SIGNED_OUT';
  if (error.status === 403) return 'FORBIDDEN';
  // the route exists only where the deployment turned the page on
  return error.status === 404 ? 'UNAVAILABLE' : 'UNKNOWN';
}

export function RolesPage({ api, onSignIn }: { api: RolesApi; onSignIn?: () => void }) {
  const { t } = useTranslation('roles');
  const tx = t as unknown as LooseText;
  /** a code this version does not know yet is shown as it is */
  const label = (group: string, code: string) =>
    tx(`${group}.${code.replaceAll('.', '_')}`, { defaultValue: code });
  const ready = useShellTokens();
  const heading = useRef<HTMLHeadingElement>(null);
  const [data, setData] = useState<RolesView>();
  const [failure, setFailure] = useState<Failure>();
  const [round, setRound] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailure(undefined);
    api(controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setData(next);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailure(failureOf(error));
      },
    );
    return () => controller.abort();
  }, [api, round]);

  if (!ready)
    return (
      <main className="rp-root" aria-busy="true">
        <p className="rp-muted">{t('loading')}</p>
      </main>
    );

  return (
    <main className="rp-root">
      <header className="rp-head">
        <h1 ref={heading} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="rp-muted">{t('intro')}</p>
      </header>

      {failure ? (
        <section role="alert" className="rp-alert">
          <p>{t(`errors.${failure}`)}</p>
          {failure === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure === 'UNKNOWN' ? (
            <Button
              onPress={() => {
                heading.current?.focus();
                setRound((value) => value + 1);
              }}
            >
              {t('retry')}
            </Button>
          ) : null}
        </section>
      ) : null}

      {/* always there, so a screen reader hears it change */}
      <p role="status" className="rp-hidden">
        {failure ? '' : t(data ? 'ready' : 'loading')}
      </p>
      {!data && !failure ? <div className="rp-skeleton" /> : null}
      {data && !failure && data.capabilities.length === 0 ? (
        <p className="rp-muted">{t('empty')}</p>
      ) : null}

      {data && !failure && data.capabilities.length > 0 ? (
        <>
          {/* a plain table: rows grouped under headings, which the shared Table cannot express */}
          <div className="rp-scroll" role="region" aria-label={t('tableRegion')} tabIndex={0}>
            <table className="rp-table">
              <caption className="rp-hidden">{t('title')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('columns.capability')}</th>
                  {data.roles.map((role) => (
                    <th key={role.id} scope="col" abbr={label('roles', role.id)}>
                      <span className="rp-block">{label('roles', role.id)}</span>
                      <span className="rp-count">
                        {role.members === null ? t('addOn') : t('members', { count: role.members })}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              {groupCapabilities(data.capabilities).map((group) => (
                <tbody key={group.id}>
                  <tr className="rp-group">
                    <th scope="rowgroup" colSpan={data.roles.length + 1}>
                      <span>{label('groups', group.id)}</span>
                    </th>
                  </tr>
                  {group.rows.map((row) => (
                    <tr key={row.id}>
                      <th scope="row" abbr={label('capabilities', row.id)}>
                        <span className="rp-block">{label('capabilities', row.id)}</span>
                        <span className="rp-muted">
                          {tx(`details.${row.id}`, { defaultValue: '' })}
                        </span>
                      </th>
                      {data.roles.map(({ id }) => {
                        const cell = row.roles[id];
                        return (
                          <td key={id}>
                            {cell ? (
                              <>
                                <span className="rp-block rp-level">
                                  {label('levels', cell.level)}
                                </span>
                                <span className="rp-muted">{label('scopes', cell.scope)}</span>
                              </>
                            ) : (
                              <>
                                <span aria-hidden="true" className="rp-muted">
                                  –
                                </span>
                                <span className="rp-hidden">{t('noAccess')}</span>
                              </>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
          <section className="rp-notes" aria-label={t('notes.title')}>
            <h2>{t('notes.title')}</h2>
            <ul>
              <li>{t('notes.levels')}</li>
              <li>{t('notes.oneRole')}</li>
              <li>{t('notes.addOn')}</li>
              <li>{t('notes.segments')}</li>
              <li>{t('notes.queue')}</li>
              <li>{t('notes.perPerson')}</li>
              <li>{t('notes.features')}</li>
            </ul>
          </section>
        </>
      ) : null}
    </main>
  );
}
