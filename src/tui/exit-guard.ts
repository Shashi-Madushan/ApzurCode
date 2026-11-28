export interface ExitGuard {
  press(): "armed" | "exit";
  reset(): void;
}

export function createExitGuard(windowMs = 3000, now: () => number = Date.now): ExitGuard {
  let armedAt = 0;
  return {
    press() {
      const t = now();
      if (armedAt > 0 && t - armedAt <= windowMs) {
        armedAt = 0;
        return "exit";
      }
      armedAt = t;
      return "armed";
    },
    reset() {
      armedAt = 0;
    },
  };
}
