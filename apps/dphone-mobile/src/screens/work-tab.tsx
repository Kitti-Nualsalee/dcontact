/**
 * Work tab (#1115 round two): callbacks to make, the preview campaign record in hand, and today's finished work.
 * Calling rings this phone first (it is the Agent's voice device), then the server calls the customer. A
 * callback is moved or cancelled here and scheduled from the wrap-up; the customer's details stay in Workspace.
 */
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Alert, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  blockedKey,
  dialable,
  inCall,
  SKIP_REASONS,
  type Callback,
  type PreviewRecord,
} from '../tasks-api';
import type { Tasks, TaskNotice } from '../use-tasks';
import { RescheduleSheet, useClock } from './callback-sheet';
import { Button, Card, EmptyState, font, Row, SectionTitle, usePalette } from '../ui/kit';

/** the server sends neither name nor number when the team may not see the customer */
const callbackName = (item: Callback, hidden: string) => item.contactName ?? item.number ?? hidden;

/** why calling is not possible right now, or undefined when it is */
export type DialBlock = 'notHere' | 'notReady' | undefined;

function Notice(props: { notice: TaskNotice; onDismiss(): void }) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const { notice } = props;
  const message =
    notice.kind === 'error'
      ? t(`work.error.${notice.key}`)
      : notice.kind === 'deferred'
        ? notice.at
          ? t('work.deferredAt', { when: clock.when(notice.at) })
          : t('work.deferred')
        : notice.kind === 'blocked'
          ? t(`work.${blockedKey(notice.reasonCode)}`)
          : t(`work.${notice.kind}`);
  // TalkBack does not read a message that just appeared, so say it
  useEffect(() => AccessibilityInfo.announceForAccessibility(message), [notice, message]);
  return (
    <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Text
        style={{
          flex: 1,
          fontSize: font.md - 1,
          lineHeight: 22,
          color: notice.kind === 'error' || notice.kind === 'blocked' ? c.danger : c.text,
        }}
      >
        {message}
      </Text>
      <Button label={t('work.dismiss')} variant="ghost" onPress={props.onDismiss} />
    </Card>
  );
}

function CallbackRow(props: {
  item: Callback;
  last: boolean;
  block: DialBlock;
  busy: boolean;
  tasks: Tasks;
  onMove(): void;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const { item } = props;
  const name = callbackName(item, t('work.customerHidden'));
  const hint = [
    item.due
      ? t('work.dueSince', { when: clock.when(item.requestedFor) })
      : clock.when(item.requestedFor),
    item.contactName ? item.number : null,
    item.team ? t('work.fromTeam') : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const originating = item.state === 'ORIGINATING';
  const locked = originating || props.busy;
  return (
    <View
      style={{
        padding: 16,
        gap: 10,
        borderBottomWidth: props.last ? 0 : 1,
        borderBottomColor: c.line,
      }}
    >
      <View accessible style={{ gap: 2 }}>
        <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>{name}</Text>
        <Text style={{ fontSize: font.base, color: item.due ? c.warning : c.muted }}>{hint}</Text>
        {item.note ? (
          <Text numberOfLines={3} style={{ fontSize: font.base, color: c.muted }}>
            {item.note}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Button
          label={originating ? t('work.calling') : t('work.call')}
          name={`${originating ? t('work.calling') : t('work.call')} ${name}`}
          variant={item.due ? 'primary' : 'secondary'}
          hint={t('work.callHint', { name })}
          disabled={locked || props.block !== undefined}
          onPress={() => props.tasks.dialCallback(item)}
        />
        <Button
          label={t('work.move')}
          name={`${t('work.move')} ${name}`}
          disabled={locked}
          onPress={props.onMove}
        />
        <Button
          label={t('work.cancel')}
          name={`${t('work.cancel')} ${name}`}
          variant="ghost"
          disabled={locked}
          onPress={() =>
            Alert.alert(
              t('work.cancelTitle'),
              t('work.cancelBody', { name, when: clock.when(item.requestedFor) }),
              [
                { text: t('work.cancelKeep'), style: 'cancel' },
                {
                  text: t('work.cancel'),
                  style: 'destructive',
                  onPress: () => props.tasks.cancelCallback(item),
                },
              ],
            )
          }
        />
      </View>
    </View>
  );
}

function PreviewCard(props: { tasks: Tasks; record: PreviewRecord; block: DialBlock }) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const { tasks, record } = props;
  const numbers = dialable(record);
  const [picked, setPicked] = useState<string>();
  const [skipping, setSkipping] = useState(false);
  const chosen = numbers.find((number) => number.identityId === picked) ?? numbers[0];
  const busy = tasks.pending !== undefined;
  const calling = inCall(record);
  const name = record.customerVisible
    ? (record.contactName ?? t('work.customerNoName'))
    : t('work.customerHidden');

  return (
    <Card>
      <View style={{ gap: 2 }}>
        <Text style={{ fontSize: font.lg, fontWeight: '600', color: c.text }}>{name}</Text>
        <Text style={{ fontSize: font.sm, color: c.muted }}>
          {[
            record.campaign.name,
            t('work.attempt', { count: record.attempts + 1, max: record.campaign.maxAttempts }),
            record.heldUntil ? t('work.heldUntil', { time: clock.time(record.heldUntil) }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      </View>
      {calling ? (
        <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.text }}>
          {record.status === 'DIALING' ? t('work.dialingHint') : t('work.connectedHint')}
        </Text>
      ) : numbers.length === 0 ? (
        <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.muted }}>
          {t('work.noDialable')}
        </Text>
      ) : numbers.length > 1 ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={t('work.number')}
          style={{ gap: 8 }}
        >
          <Text style={{ fontSize: font.sm, color: c.muted }}>{t('work.number')}</Text>
          {numbers.map((number, index) => (
            <Button
              key={number.identityId}
              label={`${chosen?.identityId === number.identityId ? '✓ ' : ''}${
                number.value ?? t('work.numberHidden', { n: index + 1 })
              }`}
              selected={chosen?.identityId === number.identityId}
              block
              onPress={() => setPicked(number.identityId)}
            />
          ))}
        </View>
      ) : (
        <Text style={{ fontSize: font.md, color: c.text }}>
          {chosen?.value ?? t('work.numberHidden', { n: 1 })}
        </Text>
      )}
      {calling ? null : skipping ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ fontSize: font.md, color: c.text }}>
            {t('work.skipTitle')}
          </Text>
          {SKIP_REASONS.map((reason) => (
            <Button
              key={reason}
              label={t(`work.skipReason.${reason}`)}
              block
              disabled={busy}
              onPress={() => {
                setSkipping(false);
                tasks.skipRecord(reason);
              }}
            />
          ))}
          <Button label={t('work.back')} variant="ghost" onPress={() => setSkipping(false)} />
        </View>
      ) : (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Button
            label={t('work.call')}
            variant="primary"
            hint={t('work.callHint', { name })}
            disabled={!chosen || busy || props.block !== undefined}
            onPress={() => chosen && tasks.dialRecord(chosen.identityId)}
          />
          <Button label={t('work.skip')} disabled={busy} onPress={() => setSkipping(true)} />
          <Button
            label={t('work.release')}
            variant="ghost"
            disabled={busy}
            onPress={tasks.releaseRecord}
          />
        </View>
      )}
    </Card>
  );
}

export function WorkTab(props: { tasks: Tasks; block: DialBlock }) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const { tasks, block } = props;
  const [moving, setMoving] = useState<Callback>();

  if (tasks.loadFailed)
    return (
      <Card style={{ gap: 12 }}>
        <Text style={{ fontSize: font.md - 1, color: c.text }}>{t('work.loadFailed')}</Text>
        <Button label={t('work.retry')} onPress={tasks.refresh} />
      </Card>
    );
  if (!tasks.features)
    return (
      <Card style={{ alignItems: 'center', paddingVertical: 28 }}>
        <Text style={{ fontSize: font.md - 1, color: c.muted }}>{t('work.loading')}</Text>
      </Card>
    );

  const { callbacks: hasCallbacks, preview: hasPreview } = tasks.features;
  const disposition = (code: string | null) =>
    code === 'CUSTOMER_ASSISTED' || code === 'FOLLOW_UP_REQUIRED'
      ? t(`wrapup.${code}`)
      : (code ?? t('work.noOutcome'));

  return (
    <>
      {tasks.notice ? <Notice notice={tasks.notice} onDismiss={tasks.dismissNotice} /> : null}
      {tasks.stale ? (
        <Card>
          <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.text }}>
            {t('work.stale')}
          </Text>
          <Button label={t('work.retry')} onPress={tasks.refresh} />
        </Card>
      ) : null}
      {block && (hasCallbacks || hasPreview) ? (
        <Card>
          <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.muted }}>
            {t(`work.block.${block}`)}
          </Text>
        </Card>
      ) : null}

      {hasCallbacks && tasks.callbacks ? (
        <>
          <SectionTitle>{t('work.callbacks')}</SectionTitle>
          {tasks.callbacks.length === 0 ? (
            <Card>
              <Text style={{ fontSize: font.md - 1, color: c.muted }}>{t('work.noCallbacks')}</Text>
            </Card>
          ) : (
            <Card padded={false}>
              {tasks.callbacks.map((item, index, items) => (
                <CallbackRow
                  key={item.id}
                  item={item}
                  last={index === items.length - 1}
                  block={block}
                  busy={tasks.pending !== undefined}
                  tasks={tasks}
                  onMove={() => setMoving(item)}
                />
              ))}
            </Card>
          )}
        </>
      ) : null}

      {moving ? (
        <RescheduleSheet
          item={moving}
          name={callbackName(moving, t('work.customerHidden'))}
          tasks={tasks}
          onClose={() => setMoving(undefined)}
        />
      ) : null}

      {hasPreview && tasks.record !== undefined ? (
        <>
          <SectionTitle>{t('work.preview')}</SectionTitle>
          {tasks.record ? (
            <PreviewCard key={tasks.record.id} tasks={tasks} record={tasks.record} block={block} />
          ) : (
            <Card>
              <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.muted }}>
                {t('work.previewIdle')}
              </Text>
              <Button
                label={tasks.pending === 'next' ? t('work.taking') : t('work.take')}
                disabled={tasks.pending !== undefined}
                onPress={tasks.takeNext}
              />
            </Card>
          )}
        </>
      ) : null}

      {tasks.today ? <SectionTitle>{t('work.today')}</SectionTitle> : null}
      {!tasks.today ? null : tasks.today.completed > 0 ? (
        <Card padded={false}>
          <Row label={t('work.completed')} value={String(tasks.today.completed)} />
          {tasks.today.byDisposition.map((row, index, items) => (
            <Row
              key={row.disposition ?? 'none'}
              label={disposition(row.disposition)}
              value={String(row.count)}
              last={index === items.length - 1}
            />
          ))}
        </Card>
      ) : (
        <EmptyState icon="work" title={t('work.nothingToday')} body={t('work.nothingTodayBody')} />
      )}

      {tasks.recent.length > 0 ? (
        <>
          <SectionTitle>{t('work.recent')}</SectionTitle>
          <Card padded={false}>
            {tasks.recent.map((item, index) => (
              <Row
                key={item.interactionId}
                label={disposition(item.disposition)}
                hint={t(`work.channel.${item.channel === 'VOICE' ? 'VOICE' : 'CHAT'}`)}
                value={clock.when(item.endedAt ?? item.recordedAt)}
                last={index === tasks.recent.length - 1}
              />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}
