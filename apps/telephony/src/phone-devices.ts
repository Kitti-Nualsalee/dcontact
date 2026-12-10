/**
 * #1112 Phone step 3: the dial string that rings every device of a Phone user at once.
 *
 * - `user/<extension>`: the device holding the user's work-session lease (Workspace audio or an attached D-Phone)
 * - `user/phone-<extension>`: the API directory forks it to the user's D-Phones on the Phone line, which ring
 *   without a lease (ADR-040 option B)
 *
 * Either may be missing; FreeSWITCH rings the rest, and fails the call only when none rings.
 */
export function phoneDeviceTargets(extension: string, sipDomain: string): string {
  return `user/${extension}@${sipDomain},user/phone-${extension}@${sipDomain}`;
}
