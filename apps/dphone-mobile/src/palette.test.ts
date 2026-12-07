import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contrast, isThemeName, palettes, signal } from './palette';

for (const [name, palette] of Object.entries(palettes)) {
  test(`${name} theme: text reaches WCAG AA (4.5:1) on every background it sits on`, () => {
    const pairs: [string, string, string][] = [
      ['text/bg', palette.text, palette.bg],
      ['text/surface', palette.text, palette.surface],
      ['text/surface2', palette.text, palette.surface2],
      ['text/sheet', palette.text, palette.sheet],
      ['text/nav', palette.text, palette.nav],
      ['muted/bg', palette.muted, palette.bg],
      ['muted/surface', palette.muted, palette.surface],
      ['muted/nav', palette.muted, palette.nav],
      ['accent/surface', palette.accent, palette.surface],
      ['accent/bg', palette.accent, palette.bg],
      ['accent/nav', palette.accent, palette.nav],
      ['danger/surface', palette.danger, palette.surface],
      ['warning/bg', palette.warning, palette.bg],
      ['warning/surface', palette.warning, palette.surface],
      ['primaryFg/primaryBg', palette.primaryFg, palette.primaryBg],
      ['readyFg/readyBg', palette.readyFg, palette.readyBg],
      ['onFg/onBg', palette.onFg, palette.onBg],
      ['text/tabPill', palette.text, palette.tabPill],
      ['muted/surface2', palette.muted, palette.surface2],
      ['accent/surface2', palette.accent, palette.surface2],
    ];
    for (const [label, fg, bg] of pairs)
      assert.ok(contrast(fg, bg) >= 4.5, `${label} is ${contrast(fg, bg).toFixed(2)}:1`);
  });

  test(`${name} theme: status dots reach 3:1 on cards and on the ready card`, () => {
    for (const dot of [palette.dotOk, palette.dotWarn, palette.dotBad, palette.dotIdle])
      assert.ok(contrast(dot, palette.surface) >= 3, `${dot} on surface`);
    assert.ok(contrast(palette.dotOk, palette.readyBg) >= 3, 'ok dot on the ready card');
  });

  test(`${name} theme: controls without text reach 3:1`, () => {
    assert.ok(contrast(palette.trackOn, palette.surface) >= 3);
    assert.ok(contrast(palette.track, palette.surface) >= 3);
    assert.ok(contrast(palette.accent, palette.tabPill) >= 3);
  });
}

test('white text on every avatar fill reaches 4.5:1', () => {
  for (const fill of [signal.avatar, signal.caller, signal.callMissed, signal.callDone])
    assert.ok(contrast(signal.onSignal, fill) >= 4.5, fill);
});

test('the white icon on the accept and decline buttons reaches 3:1', () => {
  assert.ok(contrast(signal.onSignal, signal.accept) >= 3);
  assert.ok(contrast(signal.onSignal, signal.decline) >= 3);
});

test('only the two theme names are accepted', () => {
  assert.ok(isThemeName('dark'));
  assert.ok(isThemeName('light'));
  assert.ok(!isThemeName('green'));
  assert.ok(!isThemeName(undefined));
});
