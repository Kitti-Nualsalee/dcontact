/**
 * Phone tab (#1113): the calls this phone rang for, newest first, with a filter for missed calls and a detail sheet.
 * Calling out from the phone needs a server command that does not exist yet, so there is no dialler in this round.
 */
import { useState } from 'react';
import { Modal, Pressable, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  formatDuration,
  isMissed,
  isToday,
  isYesterday,
  type CallRecord,
} from '../../../../packages/device-protocol/src/call-log';
import { signal } from '../palette';
import { Icon } from '../ui/icons';
import { Avatar, Button, Card, font, initials, Segmented, usePalette } from '../ui/kit';

type Filter = 'all' | 'missed';

function useWhen() {
  const { t, i18n } = useTranslation();
  return (at: number) => {
    const now = Date.now();
    const time = new Date(at).toLocaleTimeString(i18n.language === 'th' ? 'th-TH' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    });
    const day = isToday(at, now)
      ? t('phone.today')
      : isYesterday(at, now)
        ? t('phone.yesterday')
        : new Date(at).toLocaleDateString(i18n.language === 'th' ? 'th-TH' : 'en-GB', {
            day: 'numeric',
            month: 'short',
          });
    return { day, time };
  };
}

export function PhoneTab(props: { log: readonly CallRecord[] }) {
  const { t } = useTranslation();
  const c = usePalette();
  const when = useWhen();
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<CallRecord>();
  const shown = props.log.filter((record) => filter === 'all' || isMissed(record));
  // a name equal to the number (common on trunks, and in logs from before #1113 fixed it) is not a name
  const nameOf = (record: CallRecord) =>
    record.name && record.name !== record.number ? record.name : undefined;
  const title = (record: CallRecord) =>
    nameOf(record) ?? (record.number || t('phone.unknownCaller'));

  return (
    <>
      <Segmented<Filter>
        label={t('phone.filter')}
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: t('phone.all') },
          { value: 'missed', label: t('phone.missedFilter') },
        ]}
      />
      {shown.length === 0 ? (
        <Card style={{ alignItems: 'center', paddingVertical: 28 }}>
          <Text style={{ fontSize: font.md - 1, color: c.muted, textAlign: 'center' }}>
            {filter === 'all' ? t('phone.empty') : t('phone.emptyMissed')}
          </Text>
        </Card>
      ) : (
        <Card padded={false}>
          {shown.map((record, index) => {
            const { day, time } = when(record.at);
            const missed = isMissed(record);
            const detail = record.answered
              ? t('phone.answered', { duration: formatDuration(record.seconds) })
              : record.declined
                ? t('phone.declined')
                : t('phone.missed');
            return (
              <Pressable
                key={`${record.at}-${index}`}
                accessibilityRole="button"
                accessibilityLabel={`${title(record)}, ${detail}, ${day} ${time}`}
                onPress={() => setOpen(record)}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 14,
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                  minHeight: 64,
                  borderBottomWidth: index === shown.length - 1 ? 0 : 1,
                  borderBottomColor: c.line,
                  backgroundColor: pressed ? c.surface2 : 'transparent',
                })}
              >
                <Avatar
                  text={nameOf(record) ? initials(nameOf(record)!) : undefined}
                  icon="phone"
                  background={missed ? signal.callMissed : signal.callDone}
                />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: font.md,
                      fontWeight: '500',
                      color: missed ? c.danger : c.text,
                    }}
                  >
                    {title(record)}
                  </Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Icon
                      name={missed ? 'missed' : 'incoming'}
                      size={14}
                      color={missed ? c.danger : c.muted}
                    />
                    <Text style={{ fontSize: font.sm, color: c.muted }}>{detail}</Text>
                  </View>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={{ fontSize: font.sm, color: c.muted }}>{day}</Text>
                  <Text style={{ fontSize: font.sm, color: c.muted }}>{time}</Text>
                </View>
              </Pressable>
            );
          })}
        </Card>
      )}
      <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
        {t('phone.note')}
      </Text>

      <Modal
        visible={open !== undefined}
        transparent
        animationType="slide"
        onRequestClose={() => setOpen(undefined)}
      >
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' }}>
          {open ? (
            <View
              accessibilityViewIsModal
              style={{
                padding: 20,
                paddingBottom: 32,
                gap: 14,
                borderTopLeftRadius: 28,
                borderTopRightRadius: 28,
                backgroundColor: c.sheet,
              }}
            >
              <Text
                accessibilityRole="header"
                style={{ fontSize: font.xl - 2, fontWeight: '700', color: c.text }}
              >
                {title(open)}
              </Text>
              <Card padded={false}>
                {[
                  {
                    label: t('phone.detail.number'),
                    value: open.number || t('phone.unknownCaller'),
                  },
                  { label: t('phone.detail.when'), value: Object.values(when(open.at)).join(' ') },
                  {
                    label: t('phone.detail.result'),
                    value: open.answered
                      ? t('phone.detail.answered')
                      : open.declined
                        ? t('phone.detail.declined')
                        : t('phone.detail.missed'),
                  },
                  {
                    label: t('phone.detail.duration'),
                    value: open.answered ? formatDuration(open.seconds) : '-',
                  },
                ].map((row, index, rows) => (
                  <View
                    key={row.label}
                    accessible
                    accessibilityLabel={`${row.label}: ${row.value}`}
                    style={{
                      flexDirection: 'row',
                      gap: 12,
                      paddingHorizontal: 16,
                      paddingVertical: 12,
                      borderBottomWidth: index === rows.length - 1 ? 0 : 1,
                      borderBottomColor: c.line,
                    }}
                  >
                    <Text style={{ width: 110, fontSize: font.base, color: c.muted }}>
                      {row.label}
                    </Text>
                    <Text style={{ flex: 1, fontSize: font.md - 1, color: c.text }}>
                      {row.value}
                    </Text>
                  </View>
                ))}
              </Card>
              <Button
                variant="primary"
                label={t('phone.detail.close')}
                onPress={() => setOpen(undefined)}
                block
              />
            </View>
          ) : null}
        </View>
      </Modal>
    </>
  );
}
