/**
 * #1086 the "Campaign" tab of the work list: the Agent takes the next customer of their team's preview campaigns,
 * sees who it is before calling, then calls or skips with a reason. One record at a time; everything happens in
 * the tab itself (no dialog). The panel reads its own data; the parent only says whether a call can start now and
 * is told when one did (so D-Phone answers the ringing leg for the Agent).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, Select, toastQueue } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { governanceBlockKey } from '../callbacks/callback-model.js';
import { useCallbackWhen } from '../callbacks/callback-list.js';
import {
  SKIP_REASONS,
  type PreviewApi,
  type PreviewRecord,
  type SkipReason,
} from './preview-api.js';
import { dialableNumbers, inCall, noDialableKey, previewErrorKey } from './preview-model.js';
import './preview.css';

interface Props {
  api: PreviewApi;
  locale: string;
  /** false while the Agent cannot call (another call, not Ready); the reason is in `dialHint` */
  canDial: boolean;
  dialHint?: string;
  /** a call was placed: D-Phone will ring with it */
  onDialing(): void;
}

type Load = 'loading' | 'ready' | 'failed';

export function PreviewPanel({ api, locale, canDial, dialHint, onDialing }: Props) {
  const { t } = useTranslation('workspace');
  const when = useCallbackWhen(locale);
  const [record, setRecord] = useState<PreviewRecord | null>(null);
  const [load, setLoad] = useState<Load>('loading');
  const [busy, setBusy] = useState(false);
  /** set after asking for the next record found nothing */
  const [nothing, setNothing] = useState(false);
  const [numberId, setNumberId] = useState<string | null>(null);
  const [skipping, setSkipping] = useState(false);
  const [reason, setReason] = useState<SkipReason | null>(null);
  const [reasonMissing, setReasonMissing] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const takeRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  /** focus inside the panel once it has re-rendered (`selector` is looked up under the panel) */
  const focusSoon = (selector: string, scroll = false) =>
    requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector<HTMLElement>(selector);
      target?.focus();
      if (scroll) target?.closest('.aw-preview-skip')?.scrollIntoView({ block: 'nearest' });
    });

  const refresh = useCallback(async () => {
    try {
      const { record: held } = await api.held();
      setRecord(held);
      setLoad('ready');
    } catch {
      setLoad((current) => (current === 'loading' ? 'failed' : current));
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  // while the call runs, look again so the record leaves the panel once the result is recorded
  const calling = inCall(record);
  useEffect(() => {
    if (!calling) return;
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => window.clearInterval(timer);
  }, [calling, refresh]);

  const numbers = record ? dialableNumbers(record) : [];
  const chosen = numbers.find((number) => number.identityId === numberId) ?? numbers[0];

  const fail = (error: unknown) => {
    toastQueue.add(
      { title: t(`preview.error.${previewErrorKey(error)}`), tone: 'critical' },
      { timeout: 8000 },
    );
  };

  const afterDone = (focus: 'take' | 'heading') => {
    setSkipping(false);
    setReason(null);
    setReasonMissing(false);
    setNumberId(null);
    requestAnimationFrame(() => (focus === 'take' ? takeRef.current : headingRef.current)?.focus());
  };

  async function take() {
    setBusy(true);
    try {
      const { record: next } = await api.next();
      setRecord(next);
      setNothing(next === null);
      setLoad('ready');
      afterDone(next ? 'heading' : 'take');
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  async function command(work: (current: PreviewRecord) => Promise<void>) {
    if (!record) return;
    setBusy(true);
    try {
      await work(record);
    } catch (error) {
      fail(error);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const name = (current: PreviewRecord) =>
    current.customerVisible
      ? (current.contactName ?? t('preview.customerNoName'))
      : t('preview.customerHidden');

  const dial = () =>
    command(async (current) => {
      if (!chosen) return;
      const result = await api.dial(current.id, {
        expectedVersion: current.version,
        identityId: chosen.identityId,
      });
      if (result.status === 'DIALING') {
        onDialing();
        toastQueue.add({ title: t('preview.dialingToast'), tone: 'info' }, { timeout: 6000 });
        await refresh();
        // the buttons are gone while the call runs: focus the call's status
        focusSoon('.aw-preview-calling');
        return;
      }
      const message =
        result.status === 'DEFERRED'
          ? t('preview.deferredToast', { when: when(result.nextAttemptAt) })
          : result.status === 'BLOCKED'
            ? t('preview.blockedToast', {
                reason: t(`callback.error.${governanceBlockKey(result.reasonCode)}`),
              })
            : t('preview.reviewToast');
      toastQueue.add(
        { title: message, tone: result.status === 'BLOCKED' ? 'critical' : 'attention' },
        { timeout: 10000 },
      );
      setRecord(null);
      afterDone('take');
    });

  const skip = () => {
    if (!reason) {
      setReasonMissing(true);
      focusSoon('.aw-preview-skip button', true);
      return;
    }
    return command(async (current) => {
      await api.skip(current.id, { expectedVersion: current.version, reasonCode: reason });
      toastQueue.add(
        { title: t('preview.skippedToast', { name: name(current) }), tone: 'success' },
        { timeout: 6000 },
      );
      setRecord(null);
      setNothing(false);
      afterDone('take');
    });
  };

  const release = () =>
    command(async (current) => {
      await api.release(current.id, { expectedVersion: current.version });
      toastQueue.add(
        { title: t('preview.releasedToast', { name: name(current) }), tone: 'success' },
        { timeout: 6000 },
      );
      setRecord(null);
      setNothing(false);
      afterDone('take');
    });

  if (load === 'failed' && !record) {
    return (
      <div className="aw-empty">
        <strong>{t('preview.loadFailed')}</strong>
        <Button size="sm" variant="secondary" onPress={() => void refresh()}>
          {t('preview.retry')}
        </Button>
      </div>
    );
  }
  if (load === 'loading') {
    // the size of a held customer, so the panel does not jump when it arrives
    return (
      <div
        className="aw-preview aw-preview-skeleton"
        role="status"
        aria-label={t('preview.loading')}
      >
        <span className="aw-preview-bone" data-size="sm" />
        <span className="aw-preview-bone" data-size="lg" />
        <span className="aw-preview-bone" data-size="md" />
        <span className="aw-preview-bone" data-size="md" />
        <span className="aw-preview-bone" data-size="button" />
      </div>
    );
  }

  if (!record) {
    return (
      <div className="aw-empty aw-preview-take" ref={takeRef} tabIndex={-1}>
        <strong>{nothing ? t('preview.nothing') : t('preview.idle')}</strong>
        <span>{nothing ? t('preview.nothingHint') : t('preview.idleHint')}</span>
        <Button variant="primary" isDisabled={busy} onPress={() => void take()}>
          {busy ? t('preview.taking') : t('preview.take')}
        </Button>
      </div>
    );
  }

  return (
    <section className="aw-preview" aria-labelledby="aw-preview-name" ref={panelRef}>
      <div className="aw-preview-head">
        <span className="aw-work-meta">{record.campaign.name}</span>
        <h3 id="aw-preview-name" className="aw-preview-name" ref={headingRef} tabIndex={-1}>
          {name(record)}
        </h3>
        <span className="aw-preview-chips">
          <Badge tone="neutral">
            {t(`preview.purpose.${purposeKey(record.campaign.purpose)}`)}
          </Badge>
          <Badge tone="neutral">
            {t('preview.attempt', {
              count: record.attempts + (calling ? 0 : 1),
              max: record.campaign.maxAttempts,
            })}
          </Badge>
        </span>
      </div>

      {record.lastReasonCode && !calling ? (
        <p className="aw-copy aw-preview-last">
          {t(`preview.last.${lastKey(record.lastReasonCode)}`)}
        </p>
      ) : null}

      {calling ? (
        <div className="aw-preview-calling" role="status" tabIndex={-1}>
          <strong>
            {record.status === 'DIALING' ? t('preview.dialing') : t('preview.connected')}
          </strong>
          <span>
            {record.status === 'DIALING' ? t('preview.dialingHint') : t('preview.connectedHint')}
          </span>
        </div>
      ) : (
        <>
          {numbers.length === 0 ? (
            <p className="aw-copy aw-preview-warning">{t(`preview.${noDialableKey(record)}`)}</p>
          ) : numbers.length === 1 ? (
            <dl className="aw-preview-number">
              <dt>{t('preview.number')}</dt>
              <dd className="aw-v3-mono">{chosen?.value ?? t('preview.numberHidden')}</dd>
            </dl>
          ) : (
            <Select
              label={t('preview.number')}
              selectedKey={chosen?.identityId ?? null}
              onSelectionChange={(key) => setNumberId(String(key))}
              options={numbers.map((number, index) => ({
                id: number.identityId,
                label: number.value ?? t('preview.numberHiddenN', { n: index + 1 }),
              }))}
            />
          )}
          {record.heldUntil ? (
            <p className="aw-copy aw-preview-held">
              {t('preview.heldUntil', { when: when(record.heldUntil) })}
            </p>
          ) : null}
          {!record.customerVisible ? (
            <p className="aw-copy aw-preview-warning">{t('preview.notAllowedHint')}</p>
          ) : !canDial && dialHint ? (
            <p className="aw-copy aw-preview-hint">{dialHint}</p>
          ) : null}

          {skipping ? (
            <div className="aw-preview-skip" role="group" aria-labelledby="aw-preview-skip-title">
              <strong id="aw-preview-skip-title">{t('preview.skipTitle')}</strong>
              <Select
                label={t('preview.skipReason')}
                selectedKey={reason}
                onSelectionChange={(key) => {
                  setReason(key as SkipReason);
                  setReasonMissing(false);
                }}
                isInvalid={reasonMissing}
                errorMessage={reasonMissing ? t('preview.skipReasonMissing') : undefined}
                options={SKIP_REASONS.map((value) => ({
                  id: value,
                  label: t(`preview.reason.${value}`),
                }))}
              />
              <span className="aw-preview-help">{t('preview.skipHelp')}</span>
              <div className="aw-preview-actions">
                <Button variant="primary" isDisabled={busy} onPress={() => void skip()}>
                  {t('preview.skipConfirm')}
                </Button>
                <Button
                  variant="ghost"
                  isDisabled={busy}
                  onPress={() => {
                    setSkipping(false);
                    setReasonMissing(false);
                    focusSoon('[data-preview-skip]');
                  }}
                >
                  {t('preview.skipBack')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="aw-preview-actions">
              <Button
                variant="primary"
                isDisabled={busy || !canDial || !chosen || !record.customerVisible}
                aria-label={t('preview.dialLabel', { name: name(record) })}
                onPress={() => void dial()}
              >
                {t('preview.dial')}
              </Button>
              <Button
                variant="secondary"
                isDisabled={busy}
                data-preview-skip
                onPress={() => {
                  setSkipping(true);
                  focusSoon('.aw-preview-skip button', true);
                }}
              >
                {t('preview.skip')}
              </Button>
              <Button variant="ghost" isDisabled={busy} onPress={() => void release()}>
                {t('preview.release')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** the purposes the catalog names; an unknown one reads as service */
function purposeKey(purpose: string): 'SERVICE' | 'COLLECTION' | 'MARKETING' {
  return purpose === 'COLLECTION' || purpose === 'MARKETING' ? purpose : 'SERVICE';
}

/** why the record came back, from the last code the server kept (a skip reason, an unanswered call, Governance) */
function lastKey(code: string): 'skipped' | 'notConnected' | 'other' {
  if ((SKIP_REASONS as readonly string[]).includes(code)) return 'skipped';
  if (code === 'NOT_CONNECTED') return 'notConnected';
  return 'other';
}
