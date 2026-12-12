/**
 * #1194: prints the current OTP of a platform dev user (and the key to add it to an authenticator app), so a person
 * can sign in to the Platform Console on the dev stack. Dev users only: the secrets are the known ones in
 * keycloak-platform-setup.mjs.
 *
 * usage: node scripts/platform-dev-otp.mjs [username]   (default: trunk-operator@platform.local)
 */
import { PLATFORM_DEV_USERS } from './keycloak-platform-setup.mjs';
import { totp } from './keycloak-platform-login.mjs';

const username = process.argv[2] ?? 'trunk-operator@platform.local';
const user = PLATFORM_DEV_USERS.find((item) => item.username === username);
if (!user) {
  console.error(
    `unknown dev user ${username}; one of: ${PLATFORM_DEV_USERS.map((item) => item.username).join(', ')}`,
  );
  process.exit(1);
}

/** RFC 4648 base32 without padding: what authenticator apps expect as the setup key */
function base32(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const byte of Buffer.from(text, 'utf8')) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let index = 0; index < bits.length; index += 5)
    out += alphabet[parseInt(bits.slice(index, index + 5).padEnd(5, '0'), 2)];
  return out;
}

const secondsLeft = 30 - (Math.floor(Date.now() / 1000) % 30);
console.log(`user:       ${user.username}`);
console.log(`password:   ${user.password}`);
console.log(`otp now:    ${totp(user.totpSecret)}  (valid ${secondsLeft}s more)`);
console.log(`setup key:  ${base32(user.totpSecret)}  (TOTP, SHA1, 6 digits, 30 s)`);
