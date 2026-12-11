/**
 * #1112 Phone step 3: the dial string that rings every device of a Phone user at once.
 *
 * `user/phone-<extension>` is answered by the API directory with one fork (ADR-040 option B): the registration of
 * the user's work-session lease (Workspace audio or an attached D-Phone) and every D-Phone on the Phone line, which
 * rings without a lease. It must stay the only target: FreeSWITCH calls only the first element of a fork nested
 * inside an outer fork, and the originate must not set `origination_uuid`: one uuid for the fork rings only the
 * first device. No device at all = the directory has no entry and the call fails as unregistered.
 */
export function phoneDeviceTargets(extension: string, sipDomain: string): string {
  return `user/phone-${extension}@${sipDomain}`;
}
