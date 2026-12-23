/** A timeout whose clock can stop: a limit on work must not run while the work waits for a person. */
export class PausableTimer {
  readonly #onExpire: () => void;
  #left: number;
  #since = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #cleared = false;

  constructor(ms: number, onExpire: () => void) {
    this.#left = ms;
    this.#onExpire = onExpire;
    this.resume();
  }

  /** `paused`: stop the clock, or let it go on with the time left. */
  set(paused: boolean): void {
    if (paused) {
      this.pause();
    } else {
      this.resume();
    }
  }

  pause(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#left = Math.max(0, this.#left - (Date.now() - this.#since));
    }
  }

  resume(): void {
    if (!this.#timer && !this.#cleared) {
      this.#since = Date.now();
      this.#timer = setTimeout(this.#onExpire, this.#left);
    }
  }

  /** For good: nothing starts it again. */
  clear(): void {
    this.pause();
    this.#cleared = true;
  }
}
