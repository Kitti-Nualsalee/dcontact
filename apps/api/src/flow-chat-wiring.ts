import { FlowChatHost } from './flow-chat-host.js';
import { appendChatMessage, recordChatEnd } from './webchat-service.js';

/** #1201 the flow host of the chat channels: flow messages are SYSTEM messages of the conversation. */
export function createChatFlowHost(now: () => Date = () => new Date()): FlowChatHost {
  return new FlowChatHost({
    now,
    say: async (tx, message) => {
      await appendChatMessage(tx, {
        tenantId: message.tenantId,
        conversationId: message.conversationId,
        channelAccountId: message.channelAccountId,
        interactionId: message.interactionId,
        sender: 'SYSTEM',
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
