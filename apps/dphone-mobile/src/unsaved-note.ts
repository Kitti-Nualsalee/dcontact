/**
 * The wrap-up note nothing has saved yet (AM2.2). When the screen goes away with such a note, the Agent gets the text
 * back; a note the server took is never reported.
 */
export class UnsavedNote {
  private text = '';
  private sent: string | undefined;
  private shown = true;

  constructor(private readonly report: (text: string) => void) {}

  write(text: string): void {
    this.text = text;
  }

  get saving(): boolean {
    return this.sent !== undefined;
  }

  saveStarted(): void {
    this.sent = this.text;
  }

  /** the screen can still be there after a successful save: React takes it away a moment later */
  saveEnded(saved: boolean): void {
    // what was typed during the save is not in it
    if (saved && this.text === this.sent) this.text = '';
    this.sent = undefined;
    if (!this.shown) this.reportLeft();
  }

  screenShown(): void {
    this.shown = true;
  }

  /** during a save its answer decides */
  screenGone(): void {
    this.shown = false;
    if (!this.saving) this.reportLeft();
  }

  private reportLeft(): void {
    if (!this.text) return;
    const text = this.text;
    this.text = '';
    this.report(text);
  }
}
