-- #1222: the weeks of history behind a forecast (samples per weekday), next to the days that had work. A centre open
-- Monday to Friday never has 42 days with work in eight weeks, so days alone flagged every one of them as thin.
-- NULL = calculated before this column existed; the next run fills it in.
ALTER TABLE wfm_forecasts
  ADD COLUMN history_weeks_used integer CHECK (history_weeks_used >= 0);
