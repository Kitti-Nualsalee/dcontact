import { useTranslation } from 'react-i18next';

/** what an automated flow gathered from the customer before the work reached the Agent */
export type FlowDataItem = { key: string; label: string; value: string | number | boolean };

export function FlowData({ items }: { items: readonly FlowDataItem[] | undefined }) {
  const { t } = useTranslation('workspace');
  if (!items?.length) return null;
  return (
    <section className="aw-chat-flow" aria-label={t('chat.flow.title')}>
      <strong>{t('chat.flow.title')}</strong>
      <dl>
        {items.map((item) => (
          <div key={item.key}>
            <dt>{item.label}</dt>
            <dd>{String(item.value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
