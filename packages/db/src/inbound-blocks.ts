import { Prisma } from '@prisma/client';

/**
 * A caller's number in E.164, as the history and the block rules keep it; undefined when it is withheld or not a
 * phone number. A Thai national number (`0` + 8-9 digits) and `66...` without the plus are Thai numbers
 */
export function callerE164(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const digits = value.trim();
  if (/^\+[1-9][0-9]{7,14}$/.test(digits)) return digits;
  if (/^0[1-9][0-9]{7,8}$/.test(digits)) return `+66${digits.slice(1)}`;
  if (/^66[1-9][0-9]{7,8}$/.test(digits)) return `+${digits}`;
  return undefined;
}

export interface InboundBlock {
  ruleId: string;
}

/**
 * #1327 (AM8): the rule that refuses a call from this number, if any. The most specific rule decides: the whole number
 * before any prefix, a longer prefix before a shorter one. A withheld number matches nothing.
 */
export async function inboundBlock(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  caller: string | undefined,
): Promise<InboundBlock | undefined> {
  const number = callerE164(caller);
  if (!number) return undefined;
  // every start of the number, so that the unique index finds the rules
  const starts = Array.from({ length: number.length - 2 }, (_, index) =>
    number.slice(0, index + 3),
  );
  // a list that cannot be read (a node newer than its database) must not cost the call: the caller is let through
  await transaction.$executeRaw`SAVEPOINT inbound_block`;
  try {
    const [rule] = await transaction.$queryRaw<{ id: string; effect: string }[]>`
      SELECT id, effect FROM inbound_block_rules
      WHERE tenant_id = ${tenantId}::uuid AND (expires_at IS NULL OR expires_at > clock_timestamp())
        AND ((kind = 'NUMBER' AND value = ${number}) OR (kind = 'PREFIX' AND value = ANY(${starts})))
      ORDER BY kind = 'NUMBER' DESC, char_length(value) DESC LIMIT 1`;
    await transaction.$executeRaw`RELEASE SAVEPOINT inbound_block`;
    return rule?.effect === 'BLOCK' ? { ruleId: rule.id } : undefined;
  } catch (error) {
    await transaction.$executeRaw`ROLLBACK TO SAVEPOINT inbound_block`;
    console.error(
      '[inbound-blocks] the block list could not be read; the call is let through',
      error,
    );
    return undefined;
  }
}

/** the same, and counts the refused call on the rule */
export async function refuseBlockedCaller(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  caller: string | undefined,
): Promise<boolean> {
  const block = await inboundBlock(transaction, tenantId, caller);
  if (!block) return false;
  await transaction.$executeRaw`
    UPDATE inbound_block_rules SET hit_count = hit_count + 1, last_hit_at = clock_timestamp()
    WHERE tenant_id = ${tenantId}::uuid AND id = ${block.ruleId}::uuid`;
  return true;
}
