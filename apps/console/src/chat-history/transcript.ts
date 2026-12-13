/**
 * #1044: the conversation of a finished chat as the history pages read it, and how it becomes `ChatTranscript` lines
 *
 * kept free of React so the mapping can be unit tested
 */
import type { ChatTranscriptMessage } from '@d-contact/ui-react';
import { HISTORY_CHANNELS, type HistoryChannel } from '../agent-history/model.js';

export const END_REASONS = [
  'CUSTOMER_ENDED',
  'AGENT_ENDED',
  'IDLE_TIMEOUT',
  'CUSTOMER_LEFT',
  // #1201 the automated flow finished the chat itself
  'FLOW_ENDED',
] as const;
export type EndReason = (typeof END_REASONS)[number];

export interface WorkTranscriptMessage {
  id: string;
  at: string;
  from: 'visitor' | 'agent' | 'system';
  text?: string;
  /** a system line: `AGENT_JOINED` or the end reason */
  event?: string;
  /** #1054 a LINE customer's message that is not text: LINE's type (sticker, image, video, audio, file, location, …) */
  other?: string;
  /** #1201 written by the tenant's automated flow, not by the Agent */
  bot?: boolean;
}

export interface WorkTranscript {
  interactionId: string;
  channel: HistoryChannel;
  endReason: EndReason | null;
  customerLinked: boolean;
  /** the short label the Agent saw for the visitor in Workspace */
  visitorLabel?: string | null;
  queueName?: string | null;
  messages: WorkTranscriptMessage[];
}

export function isWorkTranscript(value: unknown): value is WorkTranscript {
  if (!value || typeof value !== 'object') return false;
  const transcript = value as WorkTranscript;
  return (
    typeof transcript.interactionId === 'string' &&
    (HISTORY_CHANNELS as readonly string[]).includes(transcript.channel) &&
    (transcript.endReason === null ||
      (END_REASONS as readonly string[]).includes(transcript.endReason)) &&
    typeof transcript.customerLinked === 'boolean' &&
    Array.isArray(transcript.messages) &&
    transcript.messages.every(
      (message) =>
        !!message &&
        typeof message.id === 'string' &&
        typeof message.at === 'string' &&
        (message.from === 'visitor' || message.from === 'agent' || message.from === 'system'),
    )
  );
}

/** who closed the chat, as the catalog key under `chat.closedBy` */
export function closedByKey(
  endReason: EndReason | null,
): 'AGENT' | 'CUSTOMER' | 'IDLE' | 'FLOW' | null {
  switch (endReason) {
    case 'AGENT_ENDED':
      return 'AGENT';
    case 'CUSTOMER_ENDED':
    case 'CUSTOMER_LEFT':
      return 'CUSTOMER';
    case 'IDLE_TIMEOUT':
      return 'IDLE';
    case 'FLOW_ENDED':
      return 'FLOW';
    default:
      return null;
  }
}

/** the number of lines a person wrote (system lines and the automated flow's are not counted) */
export function writtenCount(transcript: Pick<WorkTranscript, 'messages'>): number {
  return transcript.messages.filter((message) => message.from !== 'system' && !message.bot).length;
}

export interface TranscriptText {
  visitor: string;
  agent: string;
  /** #1201 the author of the automated flow's lines; the Agent's label when not given */
  bot?: string;
  /** text of a system line; the agent's name fills `{{agent}}` */
  system(event: string | undefined): string;
  /** placeholder for a customer's message that is not text; receives LINE's message type */
  other?(type: string): string;
  time(at: string): string;
}

/**
 * the reader of a history page is not a party to the chat, so the visitor is on the left, the Agent on the right,
 * and every line names its sender (colour and side are never the only cue)
 */
export function toTranscriptMessages(
  transcript: Pick<WorkTranscript, 'messages'>,
  text: TranscriptText,
): ChatTranscriptMessage[] {
  return transcript.messages.map((message) => {
    const time = text.time(message.at);
    if (message.from === 'system')
      return { id: message.id, side: 'system', text: text.system(message.event), time };
    return {
      id: message.id,
      side: message.from === 'agent' ? 'self' : 'other',
      author:
        message.from === 'agent'
          ? message.bot
            ? (text.bot ?? text.agent)
            : text.agent
          : text.visitor,
      time,
      text:
        message.text ?? (message.other !== undefined ? (text.other?.(message.other) ?? '') : ''),
      ...(message.text === undefined && message.other !== undefined ? { placeholder: true } : {}),
    };
  });
}
