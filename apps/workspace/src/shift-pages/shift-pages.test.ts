import assert from 'node:assert/strict';
import test from 'node:test';
import { SHIFT_PAGES, shiftAreaOf, type ShiftPageId } from './shift-pages.js';

test('#1185 U5: the six Supervisor pages open under the team button, the rest under my work', () => {
  const team: ShiftPageId[] = [
    'team-recordings',
    'team-history',
    'team-evaluations',
    'wfm-time-off',
    'wfm-adherence',
    'outbound-preview',
  ];
  for (const id of team) assert.equal(shiftAreaOf(id), 'team', id);
  for (const id of Object.keys(SHIFT_PAGES) as ShiftPageId[])
    if (!team.includes(id)) assert.equal(shiftAreaOf(id), 'work', id);
});
