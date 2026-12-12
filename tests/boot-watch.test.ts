import { expect, test } from 'bun:test';
import { startBootWatch, type BootObservation, type BootWatchOptions } from '../src/boot-watch';

type Fixture = {
  options: BootWatchOptions;
  scheduled: { task: () => void; delay: number }[];
  cancelled: ReturnType<typeof setTimeout>[];
  progress: { progress: number; label: string | undefined }[];
  counters: { screens: number; asks: number; timeouts: number; ends: number };
};

function fixture(observations: (BootObservation | null)[], active = true): Fixture {
  const scheduled: { task: () => void; delay: number }[] = [];
  const cancelled: ReturnType<typeof setTimeout>[] = [];
  const progress: { progress: number; label: string | undefined }[] = [];
  const counters = { screens: 0, asks: 0, timeouts: 0, ends: 0 };
  const options: BootWatchOptions = {
    read: async () => observations.shift() ?? null,
    isActive: () => active,
    onProgress: (value, label) => progress.push({ progress: value, label }),
    onScreen: () => { counters.screens++; },
    onAsks: () => { counters.asks++; },
    onTimeout: () => { counters.timeouts++; },
    now: () => 0,
    schedule: (task, delay) => { scheduled.push({ task, delay }); return delay as unknown as ReturnType<typeof setTimeout>; },
    cancelTimer: (timer) => { cancelled.push(timer); },
    onEnd: () => { counters.ends++; },
    pollMs: 200,
    timeoutMs: 90_000,
    progressBase: 0.2,
    progressSpan: 0.72,
  };
  return { options, scheduled, cancelled, progress, counters };
}

const flush = async (): Promise<void> => { await Bun.sleep(0); };
const nextPoll = (f: Fixture) => {
  const at = f.scheduled.findIndex(s => s.delay === f.options.pollMs);
  expect(at).toBeGreaterThanOrEqual(0);
  return f.scheduled.splice(at, 1)[0].task;
};

test('boot watch maps progress, waits, and stops at the first screen', async () => {
  const testFixture = fixture([{ p: 0.5, label: 'Cargando' }, { screen: true }]);
  const watch = startBootWatch(testFixture.options);
  await flush();
  expect(testFixture.progress).toEqual([{ progress: 0.56, label: 'Cargando' }]);
  expect(testFixture.scheduled.filter(s => s.delay === 200)).toHaveLength(1);
  nextPoll(testFixture)();
  await flush();
  expect(testFixture.counters.screens).toBe(1);
  expect(testFixture.counters.ends).toBe(1);
  expect(testFixture.scheduled.filter(s => s.delay === 200)).toHaveLength(0);
  watch.cancel();
});

test('boot watch reports an interactive loading screen and a timeout', async () => {
  const asks = fixture([{ asks: true }]);
  startBootWatch(asks.options);
  await flush();
  expect(asks.counters.asks).toBe(1);

  // A read that never settles must not hold the deadline back: it is its own timer, not a check after a read.
  const timeout = fixture([null]);
  timeout.options.read = () => new Promise(() => {});
  startBootWatch(timeout.options);
  await flush();
  const deadline = timeout.scheduled.find(s => s.delay === 90_000);
  expect(deadline).toBeDefined();
  deadline!.task();
  await flush();
  expect(timeout.counters.timeouts).toBe(1);
  expect(timeout.counters.ends).toBe(1);
  // The pending read is still awaited, but nothing polls or fires again.
  expect(timeout.scheduled.filter(s => s.delay === 200)).toHaveLength(0);
});

test('boot watch ignores in-flight reads after cancellation and inactive owners', async () => {
  let resolveRead: ((value: BootObservation) => void) | undefined;
  const testFixture = fixture([]);
  testFixture.options.read = () => new Promise(resolve => { resolveRead = resolve; });
  const watch = startBootWatch(testFixture.options);
  watch.cancel();
  resolveRead!({ screen: true });
  await flush();
  expect(testFixture.counters.screens).toBe(0);
  expect(testFixture.counters.ends).toBe(1);
  expect(testFixture.progress).toEqual([]);
  // Both the poll and the deadline are cancelled.
  expect(testFixture.cancelled).toContain(90_000 as unknown as ReturnType<typeof setTimeout>);

  const inactive = fixture([{ screen: true }], false);
  startBootWatch(inactive.options);
  await flush();
  expect(inactive.counters.screens).toBe(0);
});

test('boot watch continues after a rejected read until its owner stops', async () => {
  const testFixture = fixture([]);
  testFixture.options.read = () => Promise.reject(new Error('page not ready'));
  const watch = startBootWatch(testFixture.options);
  await flush();
  expect(testFixture.scheduled.filter(s => s.delay === 200)).toHaveLength(1);
  watch.cancel();
});

test('boot watch releases its deadline when the owner becomes inactive during a read', async () => {
  let ownerActive = true;
  let resolveRead: ((value: BootObservation) => void) | undefined;
  const pending = fixture([]);
  pending.options.isActive = () => ownerActive;
  pending.options.read = () => new Promise(resolve => { resolveRead = resolve; });
  startBootWatch(pending.options);
  ownerActive = false;
  resolveRead!({ screen: true });
  await flush();
  expect(pending.counters).toEqual({ screens: 0, asks: 0, timeouts: 0, ends: 1 });
  expect(pending.cancelled).toContain(90_000 as unknown as ReturnType<typeof setTimeout>);
});

test('boot watch deadline cannot emit for an inactive owner or revive a timed-out read', async () => {
  for (const ownerActive of [false, true]) {
    let resolveRead: ((value: BootObservation) => void) | undefined;
    const pending = fixture([]);
    pending.options.read = () => new Promise(resolve => { resolveRead = resolve; });
    startBootWatch(pending.options);
    pending.options.isActive = () => ownerActive;
    const deadline = pending.scheduled.find(task => task.delay === 90_000)!;
    deadline.task();
    resolveRead!({ screen: true, p: 1 });
    await flush();
    expect(pending.counters).toEqual({ screens: 0, asks: 0, timeouts: ownerActive ? 1 : 0, ends: 1 });
    expect(pending.progress).toEqual([]);
    expect(pending.scheduled.filter(task => task.delay === 200)).toHaveLength(0);
  }
});
