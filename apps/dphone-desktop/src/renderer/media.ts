/**
 * Microphone check and ringtone for D-Phone desktop (#1106).
 */
import type { DeviceMicrophoneState } from '@d-contact/device-protocol/protocol';

/** asks for the microphone once and releases it; the OS prompt appears on first use */
export async function probeMicrophone(): Promise<DeviceMicrophoneState> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (devices.length > 0 && !devices.some((device) => device.kind === 'audioinput'))
    return 'MISSING';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    for (const track of stream.getTracks()) track.stop();
    return 'READY';
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'MISSING';
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'DENIED';
    return 'UNKNOWN';
  }
}

export interface AudioChoice {
  /** empty: the system default */
  input: string;
  output: string;
}

/** the chosen microphone, or the default one when it is unplugged */
export function openMicrophone(input: string): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: input ? { deviceId: { ideal: input } } : true,
    video: false,
  });
}

/** plays on the chosen speaker; an unplugged one falls back to the system default */
export async function applySpeaker(
  target: { setSinkId(id: string): Promise<void> },
  output: string,
): Promise<void> {
  await target.setSinkId(output).catch(() => target.setSinkId('').catch(() => undefined));
}

/** a two-tone ring made with Web Audio, so no sound file ships with the app */
export class Ringtone {
  private context: AudioContext | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private output: string) {}

  setOutput(output: string): void {
    this.output = output;
    if (this.context) void applySpeaker(this.sink(this.context), output);
  }

  start(): void {
    if (this.timer) return;
    this.context ??= new AudioContext();
    void applySpeaker(this.sink(this.context), this.output);
    void this.context.resume();
    const ring = () => this.burst();
    ring();
    this.timer = setInterval(ring, 3000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Chromium has AudioContext.setSinkId; the DOM typings do not yet */
  private sink(context: AudioContext) {
    return context as AudioContext & { setSinkId(id: string): Promise<void> };
  }

  private burst(): void {
    const context = this.context;
    if (!context) return;
    const gain = context.createGain();
    gain.connect(context.destination);
    const start = context.currentTime;
    gain.gain.setValueAtTime(0, start);
    for (let index = 0; index < 2; index += 1) {
      const at = start + index * 0.5;
      gain.gain.setTargetAtTime(0.15, at, 0.01);
      gain.gain.setTargetAtTime(0, at + 0.4, 0.02);
    }
    for (const frequency of [440, 480]) {
      const tone = context.createOscillator();
      tone.frequency.value = frequency;
      tone.connect(gain);
      tone.start(start);
      tone.stop(start + 1);
    }
  }
}
