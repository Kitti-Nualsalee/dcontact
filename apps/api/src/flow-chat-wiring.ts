import { FlowChatHost } from './flow-chat-host.js';
import { flowReplyUrl } from './flow-callbacks.js';
import { appendChatMessage, recordChatEnd } from './webchat-service.js';

/** #1201 the flow host of the chat channels: flow messages are SYSTEM messages of the conversation. */
export function createChatFlowHost(
  now: () => Date = () => new Date(),
  /** #1331 a request to an outside participant or endpoint was written; wake the worker */
  outbound?: (tenantId: string) => void,
  /** #1331 4c the public base of this API (FLOW_CALLBACK_BASE_URL); without it bots must answer at once */
  callbackBaseUrl?: string,
): FlowChatHost {
  return new FlowChatHost({
    now,
    ...(outbound ? { outbound } : {}),
    ...(callbackBaseUrl
      ? {
          replyUrl: (tenantId: string, connectionId: string) =>
            flowReplyUrl(callbackBaseUrl, tenantId, connectionId),
        }
      : {}),
    say: async (tx, message) => {
      await appendChatMessage(tx, {
        tenantId: message.tenantId,
        conversationId: message.conversationId,
        channelAccountId: message.channelAccountId,
        interactionId: message.interactionId,
        sender: message.sender,
        body: message.text,
        quickReplies: message.quickReplies,
        outbox: message.outbox,
        // a flow's prompts are bounded by its own step limit
        unlimited: true,
        now: message.now,
      });
    },
    closed: async (tx, tenantId, interactionId, at) => {
      await recordChatEnd(tx, tenantId, interactionId, 'FLOW_ENDED', at);
    },
  });
}
