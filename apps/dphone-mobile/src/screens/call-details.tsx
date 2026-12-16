/** the queue or campaign of a call and the note left for it (#1115) */
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { FlowDataItem } from '../../../../packages/device-protocol/src/call-work';
import type { CallContext } from '../call-context';
import { font, TOUCH, usePalette } from '../ui/kit';

const NOTE_LINES = 3;

/** a long note starts short, so the call controls and the wrap-up form stay in view */
function Note(props: { text: string }) {
  const { t } = useTranslation();
  const c = usePalette();
  const [open, setOpen] = useState(false);
  const long = props.text.length > 80 || props.text.split('\n').length > NOTE_LINES;
  return (
    <Pressable
      accessible
      accessibilityRole={long ? 'button' : 'text'}
      accessibilityState={long ? { expanded: open } : undefined}
      disabled={!long}
      onPress={() => setOpen(!open)}
      style={{
        alignSelf: 'stretch',
        minHeight: TOUCH,
        marginTop: 8,
        padding: 14,
        gap: 4,
        borderRadius: 14,
        backgroundColor: c.surface2,
      }}
    >
      <Text style={{ fontSize: font.sm, fontWeight: '600', color: c.muted }}>{t('call.note')}</Text>
      <Text
        numberOfLines={long && !open ? NOTE_LINES : undefined}
        style={{ fontSize: font.md, lineHeight: 24, color: c.text }}
      >
        {props.text}
      </Text>
      {long ? (
        <Text style={{ fontSize: font.base, fontWeight: '600', color: c.accent }}>
          {open ? t('call.noteLess') : t('call.noteMore')}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** #1248: what the customer told the voice flow before the call reached the Agent */
function FlowData(props: { items: readonly FlowDataItem[] }) {
  const { t } = useTranslation();
  const c = usePalette();
  return (
    <View
      style={{
        alignSelf: 'stretch',
        marginTop: 8,
        padding: 14,
        gap: 8,
        borderRadius: 14,
        backgroundColor: c.surface2,
      }}
    >
      <Text
        accessibilityRole="header"
        style={{ fontSize: font.sm, fontWeight: '600', color: c.muted }}
      >
        {t('call.flowData')}
      </Text>
      {props.items.map((item) => (
        // read as one: the label, then the answer
        <View
          key={item.key}
          accessible
          accessibilityLabel={`${item.label}: ${item.value}`}
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            columnGap: 12,
          }}
        >
          <Text style={{ flexShrink: 1, fontSize: font.md, color: c.muted }}>{item.label}</Text>
          <Text style={{ flexShrink: 1, fontSize: font.md, fontWeight: '600', color: c.text }}>
            {item.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function CallDetails(props: { context: CallContext; align?: 'center' | 'left' }) {
  const { t } = useTranslation();
  const c = usePalette();
  const { queue, campaign, note, customer, flowData } = props.context;
  const line = campaign
    ? t('call.campaign', { name: campaign })
    : queue
      ? t('call.queue', { name: queue })
      : undefined;
  const align = props.align ?? 'center';
  return (
    <>
      {customer ? (
        <Text
          accessibilityLabel={t('call.customer', {
            name: customer.company ? `${customer.name}, ${customer.company}` : customer.name,
          })}
          numberOfLines={2}
          style={{ fontSize: font.md, fontWeight: '600', color: c.text, textAlign: align }}
        >
          {customer.company ? `${customer.name} · ${customer.company}` : customer.name}
        </Text>
      ) : null}
      {line ? (
        <Text numberOfLines={2} style={{ fontSize: font.md, color: c.muted, textAlign: align }}>
          {line}
        </Text>
      ) : null}
      {flowData.length ? <FlowData items={flowData} /> : null}
      {note ? <Note key={note} text={note} /> : null}
    </>
  );
}
