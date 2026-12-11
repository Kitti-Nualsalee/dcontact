/**
 * #1112 (ADR-039 item 6): the Android string resources of the Phone call notification (plugins/phone-call-ring.js),
 * taken from the app's own catalog so the notification needs no text from the server. Thai is the app's default language (`values`); English goes to `values-en`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const KEYS = {
  dphone_push_phone_call_title: 'phoneCallTitle',
  dphone_push_phone_call_body: 'phoneCallBody',
  dphone_push_channel_name: 'channelName',
  dphone_call_open: 'callOpen',
  dphone_call_dismiss: 'callDismiss',
  dphone_call_screen_body: 'callScreenBody',
};

function escape(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');
}

function write(resources, folder, language) {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'src', 'locales', language, 'mobile.json'), 'utf8'),
  );
  const lines = Object.entries(KEYS).map(
    ([name, key]) => `  <string name="${name}">${escape(catalog.push[key])}</string>`,
  );
  const directory = path.join(resources, folder);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'dphone_push.xml'),
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${lines.join('\n')}\n</resources>\n`,
  );
}

module.exports = function withPhoneCallStrings(config) {
  return withDangerousMod(config, [
    'android',
    (modConfig) => {
      const resources = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
      );
      write(resources, 'values', 'th');
      write(resources, 'values-en', 'en');
      return modConfig;
    },
  ]);
};
