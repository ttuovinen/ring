let clock: () => number = Date.now;

/** Replace the time source (tests use this to cross deadlines without sleeping); null restores it. */
export function setClock(fn: (() => number) | null): void {
  clock = fn ?? Date.now;
}

export const nowMs = () => clock();

export const now = () => new Date(clock()).toISOString();
