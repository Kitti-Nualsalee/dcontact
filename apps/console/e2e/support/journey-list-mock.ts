import type { Page } from '@playwright/test';

/**
 * An empty Journeys page for specs that only need the page to render (shell, Home):
 * the list endpoints get no items and `GET /options` gets empty lists in its own shape,
 * so the pickers do not read list fields from the list response.
 */
export async function mockEmptyJourneyList(page: Page) {
  await page.route('**/api/v1/journey-authoring/**', (route) =>
    route.fulfill({ status: 200, json: { items: [], nextCursor: null } }),
  );
  // registered last so it wins over the catch-all above
  await page.route('**/api/v1/journey-authoring/options', (route) =>
    route.fulfill({
      status: 200,
      json: { ownerTeams: [], targetTeams: [], caseTypes: [], routingPolicies: [] },
    }),
  );
}
