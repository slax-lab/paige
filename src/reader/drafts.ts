import { call } from "../api";
import type { NoteDraft } from "../commands";

/** Keeps the text of a note in the database of the account while the user writes. An old text never replaces a new one. */
export class Drafts {
  private next?: NoteDraft;
  private running?: Promise<void>;

  constructor(private readonly bookId: string) {}

  keep(draft: NoteDraft) {
    this.next = draft;
    this.running ??= this.write();
  }

  /** Waits for the last text. A save after that removes it. */
  async settled() {
    await this.running;
  }

  private async write() {
    while (this.next) {
      const draft = this.next;
      this.next = undefined;
      // The save of the note reports an error to the user.
      await call("notes.saveDraft", { ...draft, bookId: this.bookId }).catch(() => undefined);
    }
    this.running = undefined;
  }
}
