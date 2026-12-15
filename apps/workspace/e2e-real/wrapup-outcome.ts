import type { Locator, Page } from '@playwright/test';
import { th } from '../e2e/catalog';

/** the names the two dispositions every tenant starts with have in Thai */
const SEEDED = {
  assisted: 'ช่วยลูกค้าแล้ว', // allow-thai: the seeded name of CUSTOMER_ASSISTED
  followUp: 'ต้องติดตามต่อ', // allow-thai: the seeded name of FOLLOW_UP_REQUIRED
};

/** One of the two outcomes at wrap-up: a button, or with `DISPOSITIONS=on` a radio of the queue's default set. */
export function outcome(scope: Page | Locator, kind: keyof typeof SEEDED): Locator {
  return scope
    .getByRole('button', { name: th(`workspace:wrapup.${kind}`) })
    .or(scope.getByRole('radio', { name: SEEDED[kind] }));
}
