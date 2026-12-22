import { PrismaClient } from '@d-contact/db';
import { runSoloVoiceControl } from './solo-voice-control.js';

async function main() {
  // the app role (RLS applies), not the database owner
  const url = process.env.APPLICATION_DATABASE_URL ?? process.env.DATABASE_URL;
  const database = new PrismaClient(url ? { datasources: { db: { url } } } : undefined);
  try {
    console.log(
      JSON.stringify(
        await runSoloVoiceControl(database, process.argv.slice(2), {
          tenantId: process.env.SOLO_VOICE_TENANT_ID ?? '',
          nodeId: process.env.TELEPHONY_NODE_ID ?? '',
          nodeEnv: process.env.NODE_ENV,
          voiceTargetDialTemplate: process.env.FREESWITCH_VOICE_TARGET_DIAL_TEMPLATE,
          agentDialTemplate: process.env.FREESWITCH_AGENT_DIAL_TEMPLATE,
          sipDomain: process.env.FREESWITCH_SIP_DOMAIN,
          testCustomers: process.env.SIP_TEST_CUSTOMERS,
          runtimeEnabled: process.env.OUTBOUND_VOICE_DELIVERY_ENABLED === 'true',
        }),
      ),
    );
  } finally {
    await database.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    // only the stable code, never a connection string
    const code =
      error instanceof Error && /^SOLO_[A-Z_]+$/.test(error.message) ? error.message : '';
    console.error(`SOLO_VOICE_CONTROL_FAILED ${code}`.trim());
    process.exitCode = 1;
  });
}
