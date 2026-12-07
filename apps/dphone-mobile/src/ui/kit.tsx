/**
 * Small building blocks of D-Phone mobile (#1113), drawn from the active theme. Touch targets stay at least 48dp,
 * and each control tells TalkBack its role and state.
 */
import { createContext, useContext, type ReactNode } from 'react';
import {
  Pressable,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { palettes, signal, type Palette } from '../palette';
import { Icon, type IconName } from './icons';

export const ThemeContext = createContext<Palette>(palettes.dark);
export const usePalette = () => useContext(ThemeContext);

export const TOUCH = 48;
export const font = { sm: 13, base: 14, md: 16, lg: 18, xl: 22, display: 28 } as const;

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button(props: {
  label: string;
  onPress(): void;
  variant?: ButtonVariant;
  disabled?: boolean;
  hint?: string;
  /** stretch to the row */
  block?: boolean;
  /** what TalkBack reads instead of the label; keep the label's words first */
  name?: string;
  /** one choice of a radiogroup, chosen or not */
  selected?: boolean;
}) {
  const c = usePalette();
  const variant = props.selected ? 'primary' : (props.variant ?? 'secondary');
  const background =
    variant === 'primary' ? c.primaryBg : variant === 'secondary' ? c.surface2 : 'transparent';
  const foreground =
    variant === 'primary'
      ? c.primaryFg
      : variant === 'danger'
        ? c.danger
        : variant === 'ghost'
          ? c.accent
          : c.text;
  return (
    <Pressable
      accessibilityRole={props.selected === undefined ? 'button' : 'radio'}
      accessibilityLabel={props.name}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled: props.disabled === true, checked: props.selected }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        minHeight: TOUCH,
        minWidth: TOUCH,
        paddingHorizontal: 18,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: background,
        borderWidth: variant === 'danger' ? 1 : 0,
        borderColor: c.line,
        opacity: props.disabled ? 0.5 : pressed ? 0.8 : 1,
        alignSelf: props.block ? 'stretch' : 'auto',
      })}
    >
      <Text
        style={{ fontSize: font.md, fontWeight: '600', color: foreground, textAlign: 'center' }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function Card(props: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  padded?: boolean;
}) {
  const c = usePalette();
  return (
    <View
      style={[
        { borderRadius: 20, overflow: 'hidden', backgroundColor: c.surface },
        props.padded === false ? null : { padding: 16, gap: 10 },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

export function SectionTitle(props: { children: string }) {
  const c = usePalette();
  return (
    <Text
      accessibilityRole="header"
      style={{ marginHorizontal: 6, fontSize: font.sm, fontWeight: '600', color: c.muted }}
    >
      {props.children}
    </Text>
  );
}

/** a line of a grouped list: label and hint on the left, a value or control on the right */
export function Row(props: {
  label: string;
  hint?: string;
  value?: string;
  right?: ReactNode;
  last?: boolean;
  onPress?(): void;
  /** a pressable row that cannot act right now (shown dimmed, read as disabled) */
  disabled?: boolean;
}) {
  const c = usePalette();
  // with large system text the value moves under the label instead of wrapping inside a host name
  const stacked = useWindowDimensions().fontScale >= 1.5 && props.value !== undefined;
  const body = (
    <>
      <View style={{ flex: stacked ? 0 : 1, gap: 2 }}>
        <Text style={{ fontSize: font.md, color: c.text }}>{props.label}</Text>
        {props.hint ? (
          <Text style={{ fontSize: font.sm, color: c.muted }}>{props.hint}</Text>
        ) : null}
      </View>
      {props.value ? (
        <Text
          style={{
            fontSize: font.base,
            color: c.muted,
            textAlign: stacked ? 'left' : 'right',
            maxWidth: stacked ? '100%' : '50%',
          }}
        >
          {props.value}
        </Text>
      ) : null}
      {props.right}
    </>
  );
  const style: ViewStyle = {
    minHeight: 56,
    flexDirection: stacked ? 'column' : 'row',
    alignItems: stacked ? 'flex-start' : 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: props.last ? 0 : 1,
    borderBottomColor: c.line,
  };
  return props.onPress || props.disabled ? (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        style,
        pressed ? { backgroundColor: c.surface2 } : null,
        props.disabled ? { opacity: 0.5 } : null,
      ]}
    >
      {body}
    </Pressable>
  ) : (
    <View style={style} accessible={!props.right}>
      {body}
    </View>
  );
}

/** an on/off switch; the pressable area is 48dp high around the 32dp track */
export function Toggle(props: {
  label: string;
  hint?: string;
  value: boolean;
  onChange(next: boolean): void;
}) {
  const c = usePalette();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ checked: props.value }}
      onPress={() => props.onChange(!props.value)}
      style={{ minWidth: 56, minHeight: TOUCH, alignItems: 'center', justifyContent: 'center' }}
    >
      <View
        style={{
          width: 52,
          height: 32,
          borderRadius: 16,
          padding: 3,
          justifyContent: 'center',
          alignItems: props.value ? 'flex-end' : 'flex-start',
          backgroundColor: props.value ? c.trackOn : c.track,
        }}
      >
        <View
          style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: signal.onSignal }}
        />
      </View>
    </Pressable>
  );
}

/** one choice of a few, as a radio group */
export function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange(next: T): void;
}) {
  const c = usePalette();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={props.label}
      style={{
        flexDirection: 'row',
        gap: 6,
        padding: 4,
        borderRadius: 14,
        backgroundColor: c.surface,
      }}
    >
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            onPress={() => props.onChange(option.value)}
            style={{
              flex: 1,
              minHeight: TOUCH,
              borderRadius: 10,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: selected ? c.primaryBg : 'transparent',
            }}
          >
            <Text
              style={{
                fontSize: font.md - 1,
                fontWeight: '600',
                color: selected ? c.primaryFg : c.text,
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export type Tone = 'ok' | 'warn' | 'bad' | 'idle';

export function Dot(props: { tone: Tone; size?: number }) {
  const c = usePalette();
  const size = props.size ?? 10;
  const color = { ok: c.dotOk, warn: c.dotWarn, bad: c.dotBad, idle: c.dotIdle }[props.tone];
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
  );
}

/** initials, or an icon when there is no name to take letters from (a caller known only by number) */
export function Avatar(props: {
  text?: string;
  icon?: IconName;
  size?: number;
  background?: string;
  dot?: Tone;
}) {
  const c = usePalette();
  const size = props.size ?? 44;
  return (
    // decorative: the name next to it is what TalkBack reads
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: props.background ?? signal.avatar,
      }}
    >
      {props.text ? (
        <Text style={{ color: signal.onSignal, fontSize: size * 0.36, fontWeight: '600' }}>
          {props.text}
        </Text>
      ) : (
        <Icon name={props.icon ?? 'phone'} size={size * 0.42} color={signal.onSignal} />
      )}
      {props.dot ? (
        <View
          style={{
            position: 'absolute',
            right: -2,
            top: -2,
            borderRadius: 8,
            borderWidth: 2,
            borderColor: c.bg,
          }}
        >
          <Dot tone={props.dot} size={12} />
        </View>
      ) : null}
    </View>
  );
}

export function EmptyState(props: { icon: IconName; title: string; body: string }) {
  const c = usePalette();
  return (
    <Card style={{ alignItems: 'center', paddingVertical: 32, gap: 12 }}>
      <View
        style={{
          width: 64,
          height: 64,
          borderRadius: 32,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: c.surface2,
        }}
      >
        <Icon name={props.icon} size={30} color={c.accent} />
      </View>
      <Text
        accessibilityRole="header"
        style={{ fontSize: font.lg, fontWeight: '600', color: c.text, textAlign: 'center' }}
      >
        {props.title}
      </Text>
      <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.muted, textAlign: 'center' }}>
        {props.body}
      </Text>
    </Card>
  );
}

/**
 * initials for an avatar: the first letter of the first two words. Thai leading vowels (U+0E40–U+0E44) and
 * combining marks are skipped so the initial is a consonant.
 */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words
    .slice(0, 2)
    .map((word) => Array.from(word).find((char) => !/[\u0e40-\u0e44]|\p{M}/u.test(char)) ?? '');
  return letters.join('').toUpperCase() || '?';
}
