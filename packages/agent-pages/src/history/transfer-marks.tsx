import { useTranslation } from '@d-contact/i18n/react';

/** T7 (#1267): where the customer of one piece of a transferred call came from or went to; absent on older servers */
export interface TransferMark {
  /** REQUEUED: the Agent was cut off while the customer was on hold, who then waited in the same queue again */
  kind: 'QUEUE' | 'CONSULT' | 'REQUEUED';
  agentName: string | null;
  queueName: string | null;
}
export interface TransferMarks {
  transferredFrom?: TransferMark | null;
  transferredTo?: TransferMark | null;
}

export const isTransferred = (item: TransferMarks) =>
  !!item.transferredFrom || !!item.transferredTo;

/** "Transferred from …" and "Transferred to …", one line each */
export function TransferMarkLines({ item }: { item: TransferMarks }) {
  const { t } = useTranslation('history');
  const { transferredFrom: from, transferredTo: to } = item;
  const names = (mark: TransferMark) => ({
    agent: mark.agentName ?? t('transfer.unknownAgent'),
    queue: mark.queueName ?? t('transfer.unknownQueue'),
  });
  return (
    <>
      {from ? (
        <span className="ah-transfer">
          {t(
            from.kind === 'REQUEUED' ? 'transfer.from.REQUEUED' : 'transfer.from.AGENT',
            names(from),
          )}
        </span>
      ) : null}
      {to ? <span className="ah-transfer">{t(`transfer.to.${to.kind}`, names(to))}</span> : null}
    </>
  );
}
