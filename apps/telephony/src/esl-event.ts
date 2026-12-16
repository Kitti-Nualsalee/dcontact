import type { FreeSwitchEvent } from './freeswitch-normalizer.js';

/**
 * FreeSWITCH URL-encodes every header value of a plain event (`+66810000004` arrives as `%2B66810000004`). A value that
 * cannot be decoded is kept as it came, and so is one with `%00`: the database cannot store a NUL
 */
function headerValue(encoded: string): string {
  try {
    const value = decodeURIComponent(encoded);
    return value.includes('\0') ? encoded : value;
  } catch {
    return encoded;
  }
}

/**
 * Splits the headers of an event ESL sends as text/event-plain; does not interpret command replies. This is the only
 * place header values are decoded: decoding one again would change a value that contains `%`. The body is not encoded
 */
export function parseEslEvent(frame: string): FreeSwitchEvent | undefined {
  const separator = frame.search(/\r?\n\r?\n/);
  const body = separator < 0 ? undefined : frame.slice(separator).replace(/^\r?\n\r?\n/, '');
  if (!body) return undefined;
  const eventSeparator = body.search(/\r?\n\r?\n/);
  const headers = eventSeparator < 0 ? body : body.slice(0, eventSeparator);
  const eventBody =
    eventSeparator < 0 ? undefined : body.slice(eventSeparator).replace(/^\r?\n\r?\n/, '');
  const event = Object.fromEntries(
    headers.split(/\r?\n/).flatMap((line) => {
      const delimiter = line.indexOf(': ');
      return delimiter > 0
        ? [[line.slice(0, delimiter), headerValue(line.slice(delimiter + 2))]]
        : [];
    }),
  );
  if (eventBody) event.Body = eventBody;
  return event['Event-Name'] ? event : undefined;
}
