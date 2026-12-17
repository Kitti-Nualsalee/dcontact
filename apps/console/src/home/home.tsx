import { useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  ShellIcon,
  externalLinkProps,
  type ShellNavigationState,
} from '@d-contact/ui-react';
import './home.css';

/** #684: the items come from the same shell request, with no fallback list that guesses permissions itself */
export function ConsoleHome({ navigation }: { navigation: ShellNavigationState }) {
  const { t, i18n } = useTranslation('home');
  const apps = navigation.status === 'loading' ? undefined : navigation.apps;
  const available = apps?.filter((app) => app.id !== 'home');
  // #1187 U7.1: in the management center Home is the menu itself — its areas, its names, and no page of the shift
  const management =
    navigation.status === 'ready' && navigation.management.length > 0
      ? navigation.management.filter((area) => area.id !== 'home')
      : undefined;
  const groups = management
    ? management.map((area) => {
        const ids = new Set(
          area.sections.flatMap((section) => section.items.map((item) => item.id)),
        );
        return {
          id: area.id,
          label: area.label,
          apps: available?.filter((app) => ids.has(app.id)) ?? [],
        };
      })
    : [
        {
          id: 'live',
          label: t('live'),
          apps: available?.filter((app) => app.groupId === 'live') ?? [],
        },
        {
          id: 'manage',
          label: t('manage'),
          apps: available?.filter((app) => app.groupId !== 'live') ?? [],
        },
      ];
  const nothing = groups.every((group) => group.apps.length === 0);
  return (
    <div className="home">
      <div className="home__heading">
        <h1>{t('title')}</h1>
        <p>{t('subtitle')}</p>
      </div>
      {apps === undefined ? (
        <section className="home__panel" role="status">
          <h2>{t('error')}</h2>
          <p>{t('errorDetail')}</p>
          <Button onPress={() => window.location.reload()}>{t('retry')}</Button>
        </section>
      ) : nothing ? (
        <section className="home__panel" role="status">
          <h2>{t('empty')}</h2>
          <p>{t('emptyDetail')}</p>
        </section>
      ) : (
        <section className="home__panel" aria-labelledby="home-choose">
          <h2 id="home-choose">{t(management ? 'chooseManagement' : 'choose')}</h2>
          {groups
            .filter((group) => group.apps.length > 0)
            .map((group) => (
              <section className="home__group" key={group.id} aria-labelledby={`home-${group.id}`}>
                <h3 id={`home-${group.id}`}>{group.label}</h3>
                <ul className="home__list" data-compact={management ? true : undefined}>
                  {group.apps.map((app) => (
                    <li key={app.id}>
                      <a
                        className="home__entry"
                        href={app.href}
                        {...(app.external ? externalLinkProps(app) : {})}
                      >
                        <span className="home__icon" data-app={management ? undefined : app.id}>
                          <ShellIcon
                            name={
                              management
                                ? `area-${group.id}`
                                : app.id === 'dphone-embedding'
                                  ? 'area-integrations'
                                  : app.id
                            }
                            size={management ? 22 : 28}
                          />
                        </span>
                        <span className="home__copy">
                          <span className="home__name">
                            {management
                              ? app.label
                              : t(`names.${app.id}`, { defaultValue: app.label })}
                          </span>
                          {management && !i18n.exists(`home:descriptions.${app.id}`) ? null : (
                            <span className="home__description">
                              {t(`descriptions.${app.id}`, {
                                defaultValue: t('descriptionFallback'),
                              })}
                            </span>
                          )}
                        </span>
                        <span className="home__open" aria-hidden="true">
                          {t('open')}
                          {app.external ? <ShellIcon name="external" size={18} /> : null}
                        </span>
                        {app.external ? (
                          <span className="home__sr-only">{t('external')}</span>
                        ) : null}
                      </a>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
        </section>
      )}
      <p className="home__permission">{t('permission')}</p>
    </div>
  );
}
