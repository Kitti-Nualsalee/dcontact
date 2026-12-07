/** the queue or campaign of a call and the note left for it (#1115) */
import { Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { CallContext } from '../call-context';
import { font, usePalette } from '../ui/kit';

export function CallDetails(props: { context: CallContext; align?: 'center' | 'left' }) {
  const { t } = useTranslation();
  const c = usePalette();
  const { queue, campaign, note } = props.context;
  const textAlign = props.align ?? 'center';
  const line = campaign
    ? t('call.campaign', { name: campaign })
    : queue
      ? t('call.queue', { name: queue })
      : undefined;
  return (
    <>
      {line ? (
        <Text numberOfLines={2} style={{ fontSize: font.md, color: c.muted, textAlign }}>
          {line}
        </Text>
      ) : null}
      {note ? (
        <View
          accessible
          style={{
            alignSelf: 'stretch',
            padding: 14,
            gap: 4,
            borderRadius: 14,
            backgroundColor: c.surface2,
          }}
        >
          <Text style={{ fontSize: font.sm, fontWeight: '600', color: c.muted }}>
            {t('call.note')}
          </Text>
          <Text style={{ fontSize: font.md, lineHeight: 24, color: c.text }}>{note}</Text>
        </View>
      ) : null}
    </>
  );
}
