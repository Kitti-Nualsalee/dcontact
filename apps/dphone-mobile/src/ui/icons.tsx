/** Line icons of D-Phone mobile (#1113). Decorative: the control that holds one carries the accessible label. */
import Svg, { Circle, Path, Rect } from 'react-native-svg';

export type IconName =
  | 'home'
  | 'chat'
  | 'phone'
  | 'hangup'
  | 'work'
  | 'settings'
  | 'mic'
  | 'micOff'
  | 'keypad'
  | 'theme'
  | 'chevron'
  | 'check'
  | 'missed'
  | 'incoming';

const PHONE =
  'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z';
const GEAR =
  'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z';

export function Icon(props: {
  name: IconName;
  size?: number;
  color: string;
  strokeWidth?: number;
}) {
  const size = props.size ?? 22;
  const stroke = {
    stroke: props.color,
    strokeWidth: props.strokeWidth ?? 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    fill: 'none',
  };
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
    >
      {props.name === 'home' ? (
        <>
          <Path d="M3 11 12 4l9 7" {...stroke} />
          <Path d="M5 10v10h14V10" {...stroke} />
        </>
      ) : null}
      {props.name === 'chat' ? (
        <Path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" {...stroke} />
      ) : null}
      {props.name === 'phone' ? <Path d={PHONE} {...stroke} /> : null}
      {props.name === 'hangup' ? (
        <Path d={PHONE} {...stroke} rotation={135} origin="12, 12" />
      ) : null}
      {props.name === 'work' ? (
        <>
          <Rect x={4} y={4} width={16} height={17} rx={2} {...stroke} />
          <Path d="M9 3h6v3H9z" {...stroke} />
          <Path d="m8.5 13 2.5 2.5 4.5-5" {...stroke} />
        </>
      ) : null}
      {props.name === 'settings' ? (
        <>
          <Circle cx={12} cy={12} r={3} {...stroke} />
          <Path d={GEAR} {...stroke} />
        </>
      ) : null}
      {props.name === 'mic' || props.name === 'micOff' ? (
        <>
          <Rect x={9} y={2} width={6} height={12} rx={3} {...stroke} />
          <Path d="M5 10a7 7 0 0 0 14 0" {...stroke} />
          <Path d="M12 17v4" {...stroke} />
          {props.name === 'micOff' ? <Path d="M3 3l18 18" {...stroke} /> : null}
        </>
      ) : null}
      {props.name === 'keypad'
        ? [6, 12, 18]
            .flatMap((cx) => [5, 11, 17].map((cy) => [cx, cy]))
            .concat([[12, 22]])
            .map(([cx, cy]) => (
              <Circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={1.6} fill={props.color} />
            ))
        : null}
      {props.name === 'theme' ? (
        <>
          <Circle cx={12} cy={12} r={9} {...stroke} />
          <Path d="M12 3a9 9 0 0 1 0 18z" fill={props.color} />
        </>
      ) : null}
      {props.name === 'chevron' ? <Path d="m9 6 6 6-6 6" {...stroke} /> : null}
      {props.name === 'check' ? <Path d="m5 12 4.5 4.5L19 7" {...stroke} /> : null}
      {props.name === 'missed' ? (
        <>
          <Path d="M3 6l6 6 4-4 6 6" {...stroke} />
          <Path d="M19 9v5h-5" {...stroke} />
        </>
      ) : null}
      {props.name === 'incoming' ? (
        <>
          <Path d="M17 7 7 17" {...stroke} />
          <Path d="M15 17H7V9" {...stroke} />
        </>
      ) : null}
    </Svg>
  );
}
