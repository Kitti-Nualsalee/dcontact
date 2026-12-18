/** #1340 the wrap-up form speaks of a chat, not a call, when the work in hand is a chat */
export function wrapupKeys(chat: boolean | undefined) {
  return chat
    ? ({ title: 'wrapup.titleChat', notice: 'wrapup.noticeChat' } as const)
    : ({ title: 'wrapup.title', notice: 'wrapup.notice' } as const);
}
