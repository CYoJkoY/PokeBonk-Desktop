export type BootObservation = {
  screen?: boolean;
  asks?: boolean;
  p?: number;
  label?: string;
};

export type BootWatchOptions = {
  read: () => Promise<BootObservation | null>;
  isActive: () => boolean;
  onProgress: (progress: number, label: string | undefined) => void;
  onScreen: () => void;
  onAsks: () => void;
  onTimeout: () => void;
  now: () => number;
  schedule: (task: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelTimer: (timer: ReturnType<typeof setTimeout>) => void;
  onEnd: () => void;
  pollMs: number;
  timeoutMs: number;
  progressBase: number;
  progressSpan: number;
};

export type BootWatch = { cancel: () => void };

/** Polls the game's boot DOM with one cancellable owner; stale reads cannot emit after cancellation. */
export function startBootWatch(options: BootWatchOptions): BootWatch {
  let active = true;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const since = options.now();

  const stop = (): void => {
    if (!active) return;
    active = false;
    generation++;
    options.onEnd();
    if (timer !== undefined) { options.cancelTimer(timer); timer = undefined; }
    if (deadline !== undefined) { options.cancelTimer(deadline); deadline = undefined; }
  };

  const tick = async (): Promise<void> => {
    timer = undefined;
    if (!active || !options.isActive()) {
      stop();
      return;
    }
    const current = generation;
    let observation: BootObservation | null = null;
    try {
      observation = await options.read();
    } catch {
      observation = null;
    }
    if (!active || current !== generation) return;
    if (!options.isActive()) { stop(); return; }
    if (observation?.screen) {
      options.onScreen();
      stop();
      return;
    }
    if (observation?.asks) {
      options.onAsks();
      stop();
      return;
    }
    if (observation?.p !== undefined) {
      options.onProgress(options.progressBase + options.progressSpan * observation.p, observation.label);
    }
    timer = options.schedule(() => { void tick(); }, options.pollMs);
  };

  // An independent deadline: a read that never settles must not hold the timeout back.
  deadline = options.schedule(() => {
    deadline = undefined;
    if (!active) return;
    if (!options.isActive()) { stop(); return; }
    options.onTimeout();
    stop();
  }, Math.max(0, options.timeoutMs - (options.now() - since)));
  void tick();
  return { cancel: stop };
}
