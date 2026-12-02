/**
 * Colours, spacing and radii from the D-Contact tokens (`packages/ui/src/tokens.css`), so the phone matches
 * Workspace. Colours come from the generated token module; React Native has no CSS variables, so spacing and
 * radii repeat the token values in dp.
 */
import { tokens } from '../../../packages/ui/src/tokens.generated';

export const color = tokens;
/** --dc-space-1 … --dc-space-8 */
export const space = { 1: 2, 2: 4, 3: 6, 4: 8, 5: 12, 6: 16, 7: 20, 8: 24 } as const;
/** --dc-radius-md, -lg, -xl, -pill */
export const radius = { md: 4, lg: 5, xl: 7, pill: 999 } as const;
/** --dc-text-sm … --dc-text-xl in sp (React Native scales them with the system font size) */
export const text = { sm: 13, base: 14, md: 16, lg: 18, xl: 20 } as const;
/** the call state and page title are read at a glance, one step above --dc-text-xl */
export const display = 24;
/** touch targets: Android guidance is 48dp */
export const touch = 48;
