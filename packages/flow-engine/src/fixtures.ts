/** Test fixtures shared by the flow-engine tests (not exported from the package). */
import type { FlowDocumentV1 } from './document.js';

export const SUPPORT_QUEUE = '11111111-1111-4111-8111-111111111111';
export const BILLING_QUEUE = '22222222-2222-4222-8222-222222222222';
export const DEFAULT_QUEUE = '33333333-3333-4333-8333-333333333333';
export const SCHEDULE_ID = '44444444-4444-4444-8444-444444444444';

const GREETING_TH = 'สวัสดีค่ะ {{system.customerName}}'; // allow-thai: Thai greeting fixture
const GREETING = { th: GREETING_TH, en: 'Hello {{system.customerName}}' };

/** Greeting → business hours → topic menu → queue by topic; closed hours end the chat. */
export function supportFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'topic', type: 'string', label: 'Topic', showToAgent: true, reportable: true },
      { key: 'idCard', type: 'string', sensitive: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'greet',
        type: 'PLAY',
        config: { text: GREETING },
      },
      {
        nodeId: 'hours',
        type: 'CONDITION',
        config: { kind: 'BUSINESS_HOURS', scheduleId: SCHEDULE_ID },
      },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'QUICK_REPLY',
          prompt: { th: 'ต้องการติดต่อเรื่องอะไรคะ', en: 'How can we help?' }, // allow-thai: Thai prompt fixture
          retryPrompt: { en: 'Please pick one of the options' },
          options: [
            { portId: 'billing', label: { th: 'ค่าบริการ', en: 'Billing' }, synonyms: ['bill'] }, // allow-thai: Thai label fixture
            { portId: 'support', label: { th: 'แจ้งปัญหา', en: 'Support' } }, // allow-thai: Thai label fixture
          ],
          assign: 'topic',
          timeoutSec: 300,
          maxAttempts: 2,
        },
      },
      { nodeId: 'q_billing', type: 'QUEUE', config: { queue: { value: BILLING_QUEUE } } },
      {
        nodeId: 'q_support',
        type: 'QUEUE',
        config: { queue: { value: SUPPORT_QUEUE }, priority: { value: 5 } },
      },
      { nodeId: 'closed', type: 'END', config: { text: { en: 'We are closed now' } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'greet' } },
      { edgeId: 'e2', source: { nodeId: 'greet', portId: 'next' }, target: { nodeId: 'hours' } },
      { edgeId: 'e3', source: { nodeId: 'hours', portId: 'open' }, target: { nodeId: 'ask' } },
      { edgeId: 'e4', source: { nodeId: 'hours', portId: 'closed' }, target: { nodeId: 'closed' } },
      {
        edgeId: 'e5',
        source: { nodeId: 'ask', portId: 'billing' },
        target: { nodeId: 'q_billing' },
      },
      {
        edgeId: 'e6',
        source: { nodeId: 'ask', portId: 'support' },
        target: { nodeId: 'q_support' },
      },
      {
        edgeId: 'e7',
        source: { nodeId: 'ask', portId: 'noMatch' },
        target: { nodeId: 'q_support' },
      },
      { edgeId: 'e8', source: { nodeId: 'ask', portId: 'timeout' }, target: { nodeId: 'closed' } },
      {
        edgeId: 'e9',
        source: { nodeId: 'q_billing', portId: 'failed' },
        target: { nodeId: 'q_support' },
      },
      {
        edgeId: 'e10',
        source: { nodeId: 'q_support', portId: 'failed' },
        target: { nodeId: 'closed' },
      },
    ],
    settings: { fallbackNodeId: 'q_support' },
    layout: { nodes: { start: { x: 0, y: 0 } } },
  };
}

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

/** Deep, writable copy for tests that break the fixture on purpose. */
export function mutable<T>(value: T): Mutable<T> {
  return JSON.parse(JSON.stringify(value)) as Mutable<T>;
}
