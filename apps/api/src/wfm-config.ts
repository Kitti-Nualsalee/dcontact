/**
 * #1073: the switch for WFM scheduling (W1), per deployment.
 *
 * Off by default: the planning and my-shifts routes do not exist.
 */
export function resolveWfmScheduling(env: NodeJS.ProcessEnv): boolean {
  return onOff(env, 'WFM_SCHEDULING');
}

/**
 * #1202: the switch for the live board, planning groups and exceptions (W3). Needs WFM_SCHEDULING too: the
 * board reads published shifts. Off by default; the WFM service process reads the same variable to tick.
 */
export function resolveWfmRta(env: NodeJS.ProcessEnv): boolean {
  const on = onOff(env, 'WFM_RTA');
  if (on && !resolveWfmScheduling(env)) throw new Error('WFM_RTA=on needs WFM_SCHEDULING=on');
  return on;
}

/**
 * #1222: the switch for forecasts and staffing (W4). Needs WFM_RTA too: a forecast belongs to a planning group.
 * The WFM service process reads the same variable to roll interval statistics up.
 */
export function resolveWfmForecast(env: NodeJS.ProcessEnv): boolean {
  const on = onOff(env, 'WFM_FORECAST');
  if (on && !resolveWfmRta(env)) throw new Error('WFM_FORECAST=on needs WFM_RTA=on');
  return on;
}

/**
 * #1278: the switch for the intraday page (W5). Needs WFM_FORECAST too: it compares today with a forecast in use.
 * Only the API reads it, but the WFM service of the same release must run first: it records how far the numbers go
 * every round, and without that every interval of today reads as not measured.
 */
export function resolveWfmIntraday(env: NodeJS.ProcessEnv): boolean {
  const on = onOff(env, 'WFM_INTRADAY');
  if (on && !resolveWfmForecast(env)) throw new Error('WFM_INTRADAY=on needs WFM_FORECAST=on');
  return on;
}

function onOff(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error(`${name} must be "on" or "off"`);
}
