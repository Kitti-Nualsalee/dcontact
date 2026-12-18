import { useTranslation } from 'react-i18next';

/** what an automated flow gathered from the customer before the work reached the Agent */
export type FlowDataItem = { key: string; label: string; value: string | number | boolean };

/** #1331 what a bot said when it handed the work over */
export type FlowHandoff = { reason: string | null; summary: string | null };

export function FlowData({
  items,
  handoff,
}: {
  items: readonly FlowDataItem[] | undefined;
  handoff?: FlowHandoff | null;
}) {
  const { t } = useTranslation('workspace');
  if (!items?.length && !handoff) return null;
  return (
    <section className="aw-chat-flow" aria-label={t('chat.flow.title')}>
      <strong>{t('chat.flow.title')}</strong>
      {handoff?.summary ? (
        <p className="aw-chat-flow-handoff">
          <span>{t('chat.flow.handoff')}</span> {handoff.summary}
        </p>
      ) : null}
      <dl>
        {handoff?.reason ? (
          <div>
            <dt>{t('chat.flow.handoffReason')}</dt>
            <dd>{handoff.reason}</dd>
          </div>
        ) : null}
        {(items ?? []).map((item) => (
          <div key={item.key}>
            <dt>{item.label}</dt>
            <dd>{String(item.value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
