/**
 * PokéBonk desktop client (docs/RUNTIME.md). It loads the live game from pokebonk.com, so it is always the same version
 * as the web and the server, with the same origin (saves, accounts, captcha and co-op work unchanged). What it adds is
 * the browser settings the players can't get right by themselves: the dedicated GPU, hardware acceleration always on,
 * no throttling in the background or behind another window, real fullscreen and a window of its own.
 */
import { app, BrowserWindow, dialog, Menu, powerSaveBlocker, screen, session, shell, webContents, WebContentsView, type WebContents } from 'electron';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { anglesFor, angleFallback, angleSelection, parseDisplayPatch, SPLASH_ART, type Angle, type ClientCfg, type DisplayPatch, isRecord } from './config';
import { createNavigationPolicy } from './navigation';
import { fileSettings } from './settings';
import { desktopBridge } from './bridge';
import { coalescedTask } from './coalesced-task';
import { parseDistribution } from './distribution';
import { parseWindowState, type WinState } from './window-state';
import { langOf, tips, tr, type Lang } from './text';
import { DiscordPresence, type Activity } from './discord';
import { startUpdater } from './updater';
import { startBootWatch, type BootObservation, type BootWatch } from './boot-watch';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = (name: string) => process.argv.includes(`--${name}`);

/** The game. `--url=http://localhost:5173` points the client at `npm run dev`. */
const GAME_URL = (arg('url') ?? process.env.POKEBONK_URL ?? 'https://pokebonk.com').replace(/\/$/, '');
const navigation = createNavigationPolicy(GAME_URL, pathToFileURL(join(__dirname, '..', 'static', 'offline.html')).href);
const sameSite = navigation.isGame;
const SELFTEST = arg('selftest');
/** What the self-test window did, in order, and the timer that ends it when the page never loads. */
const selftestLog: string[] = [];
let selftestDeadline: ReturnType<typeof setTimeout> | undefined;
const SELFTEST_METRICS = { intervalMs: 1000, maxSamples: 600 } as const;
const selftestWork = { bootReads: 0, splashWrites: 0 };
// Diagnostics never read or overwrite a player's profile or live window settings.
if (SELFTEST) {
  const dir = SELFTEST, profile = resolve(dir, 'profile');
  mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  /**
   * A self-test has to end by itself even when the page never loads: on a CI runner with no way to the game,
   * `did-finish-load` stayed pending for ever, no report was written, and the job killed the process after 90 s with
   * nothing to show. `--selftest-deadline=<ms>` records what happened and exits non-zero, so a stuck client is a loud
   * failure in a couple of minutes instead of a silent timeout.
   */
  const deadline = Number(arg('selftest-deadline') ?? 120_000);
  selftestDeadline = setTimeout(() => {
    selftestDeadline = undefined;
    const why = 'the window did not finish loading in ' + deadline + ' ms';
    console.error('[selftest] ' + why + (selftestLog.length ? ': ' + selftestLog.join(' > ') : ''));
    try {
      writeFileSync(join(dir, 'report.json'), JSON.stringify({ loaded: false, error: why, events: selftestLog, url: GAME_URL,
        version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome }, null, 2));
    } catch (error) { console.error('[selftest] could not write the report', error); }
    app.exit(3);
  }, deadline);
}
const DEVTOOLS = flag('devtools') || !app.isPackaged;
const distribution = parseDistribution(JSON.parse(readFileSync(join(__dirname, '..', 'client.json'), 'utf8')) as unknown);

// ---------------- GPU and scheduling (before `ready`: Chromium reads them when it starts) ----------------
// Hybrid laptops (Optimus, MacBook Pro with two GPUs): Chromium asks for the integrated one unless told otherwise.
app.commandLine.appendSwitch('force_high_performance_gpu');
// Chromium's GPU blocklist turns WebGL to software (about 10 fps) on some drivers that run the game fine.
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
// A browser slows timers and frames of a page in the background or covered by another window: in co-op the host
// kept the whole party waiting. The game pauses itself when it loses focus; nothing else should slow it.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
// The menu music starts without a first click.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Long Survival runs keep many sprite sheets and particles alive: a larger heap than a browser tab gets.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096');

/**
 * Settings of the client itself (Ajustes → Pantalla, see `display` below), in `client.json` of the data folder.
 * V-Sync is a Chromium switch, so it applies on the next launch: off, frames are not tied to the monitor
 * (more FPS than its refresh, with tearing) and the game's «Límite de FPS» is the only cap.
 */
const ANGLES = anglesFor(process.platform);
const settings = fileSettings(join(app.getPath('userData'), 'client.json'), ANGLES, (message, error) => console.warn('[settings]', message, error));
const readCfg = () => settings.read();
const writeCfg = (patch: Partial<ClientCfg>) => settings.write(patch);

/**
 * Graphics backend (Ajustes → Pantalla → Motor gráfico): which API ANGLE turns WebGL into. «auto» is Chromium's
 * choice (Direct3D 11 on Windows, Metal on macOS, OpenGL on Linux); some drivers crash or draw black with it and run
 * fine with another. A Chromium switch, so it applies on the next launch, like V-Sync.
 */
const ANGLE_NAMES: Record<Angle, string> = { auto: 'Auto', d3d11: 'Direct3D 11', gl: 'OpenGL', vulkan: 'Vulkan', metal: 'Metal' };

/**
 * Linux: Chromium's sandbox needs either the SUID helper (impossible inside an AppImage: it is a read-only mount, and the .deb only
 * sets it on install) or unprivileged user namespaces, which Ubuntu 24.04 (AppArmor), some Debian and hardened kernels switch off.
 * Without either, Electron aborts at launch with «The SUID sandbox helper binary was found, but is not configured correctly», and the
 * player sees an AppImage that "does nothing" (report 17906, Debian; 17955, Steam Deck from Game Mode). In that case, and only then, the
 * sandbox is turned off: the client only ever loads pokebonk.com (other sites open in the system browser, see `sameSite`).
 */
function linuxNeedsNoSandbox() {
  if (process.platform !== 'linux') return false;
  const read = (f: string) => { try { return readFileSync(f, 'utf8').trim(); } catch { return null; } };
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0') return true;
  if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1') return true;
  if (read('/proc/sys/user/max_user_namespaces') === '0') return true;
  // An AppImage on a system with an old kernel without user namespaces at all.
  return !!process.env.APPIMAGE && !existsSync('/proc/self/ns/user');
}
/**
 * It has to be on the real command line. Chromium starts its zygote (the process every page is forked from, already inside the namespace
 * sandbox) before this file runs, so `appendSwitch('no-sandbox')` from here reached the children's command lines but not the zygote: on
 * Ubuntu 24.04+ with the .deb, every renderer died at once with «Creating shared memory in /dev/shm failed: No such process» and the
 * window stayed black, while `PokeBonk --no-sandbox` typed by hand worked (pokebonk-app issue #9). So the client starts itself again with
 * the flag: one extra launch of a few hundred ms, only on those systems. An AppImage is relaunched from its file (`APPIMAGE`): its mount
 * goes away when this process ends.
 */
const RELAUNCH_NO_SANDBOX = linuxNeedsNoSandbox() && !process.argv.includes('--no-sandbox');
if (RELAUNCH_NO_SANDBOX) {
  app.relaunch({ execPath: process.env.APPIMAGE || process.execPath, args: [...process.argv.slice(1), '--no-sandbox'] });
  app.exit(0);
}
if (process.argv.includes('--no-sandbox')) app.commandLine.appendSwitch('no-sandbox');

if (!SELFTEST && !RELAUNCH_NO_SANDBOX && !app.requestSingleInstanceLock()) app.exit(0);

let launchCfg = readCfg();
const diagnosticAngle = SELFTEST ? arg('selftest-angle') : undefined;
if (diagnosticAngle !== undefined) {
  const angle = ANGLES.find(candidate => candidate === diagnosticAngle);
  if (!angle) {
    console.error(`[selftest] Unsupported graphics backend: ${diagnosticAngle}. Available: ${ANGLES.join(', ')}`);
    app.exit(2);
  } else launchCfg = { ...launchCfg, angle };
}
// A backend the player picked is on trial until the game has run for a while with it (`angleTrialOk`): if the last launch with it ended
// before that (a black window with no way to reach Ajustes, a GPU process that dies at once), this launch goes back to Automático and the
// choice is cleared.
if (!SELFTEST && launchCfg.angle !== 'auto') {
  if (launchCfg.angleTrial) { writeCfg({ angle: 'auto', angleTrial: 0 }); launchCfg = { ...launchCfg, angle: 'auto', angleTrial: 0 }; }
  else writeCfg({ angleTrial: Date.now() });
}
/**
 * Confirms the trial only after the game reaches its first screen without «No conseguimos arrancar el 3D» (`.gl-help`). The offline
 * page and a still-loading game do not prove the graphics backend works. Checked again every 25 s until the game reaches that screen.
 */
const angleTrialOk = () => {
  if (launchCfg.angle === 'auto') return;
  const wc = win && !win.isDestroyed() ? win.webContents : null;
  if (!wc) return void setTimeout(angleTrialOk, 25000).unref?.();
  if (!sameSite(wc.getURL())) return void setTimeout(angleTrialOk, 25000).unref?.();
  void wc.executeJavaScript(`!!document.querySelector('.gl-help') || !document.querySelector('#ui > .screen')`, true).catch(() => true).then((bad) => {
    if (bad) setTimeout(angleTrialOk, 25000).unref?.();
    else writeCfg({ angleTrial: 0 });
  });
};
// V-Sync stays on whatever the saved setting says (2026-10-31): with `disable-gpu-vsync` + `disable-frame-rate-limit`
// requestAnimationFrame fired thousands of times a second and the game crawled while the FPS counter said hundreds
// (docs/RUNTIME.md). The web game no longer offers the option and switches old clients back on (src/core/desktop.ts).
if (launchCfg.angle !== 'auto') {
  app.commandLine.appendSwitch('use-angle', launchCfg.angle);
  // Vulkan needs its feature on as well in this Chromium.
  if (launchCfg.angle === 'vulkan') app.commandLine.appendSwitch('enable-features', 'Vulkan');
  // ANGLE Vulkan can render correctly while DirectComposition presents a solid gray
  // window on Windows. Keep hardware Vulkan rendering and use the other presentation
  // path; capturePage() alone cannot detect this failure.
  if (launchCfg.angle === 'vulkan' && process.platform === 'win32') app.commandLine.appendSwitch('disable-direct-composition');
}

/**
 * Windows decides per executable which GPU a program uses (Settings → System → Display → Graphics). Without an
 * entry, a laptop with an RTX can run the game on the integrated GPU. We write «high performance» for this exe once,
 * and never overwrite a choice the player made there.
 */
function preferDedicatedGpuOnWindows() {
  if (process.platform !== 'win32' || !app.isPackaged || SELFTEST) return;
  const key = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences', exe = process.execPath;
  try {
    execFileSync('reg', ['query', key, '/v', exe], { stdio: 'ignore', windowsHide: true });
  } catch {
    try { execFileSync('reg', ['add', key, '/v', exe, '/t', 'REG_SZ', '/d', 'GpuPreference=2;', '/f'], { stdio: 'ignore', windowsHide: true }); } catch { /* no registry access: Chromium's own preference still applies */ }
  }
}
preferDedicatedGpuOnWindows();
// Linux with two GPUs (Mesa): render on the discrete one. A single-GPU machine ignores it. The launcher's own value is kept
// first: the self-test report has to tell an inherited DRI_PRIME from the one the client filled in (issue #11).
const inheritedDriPrime = process.env.DRI_PRIME ?? null;
if (process.platform === 'linux' && !process.env.DRI_PRIME) process.env.DRI_PRIME = '1';

app.setName('PokéBonk');
if (process.platform === 'win32') app.setAppUserModelId('com.pokebonk.desktop');

// ---------------- window state ----------------
const stateFile = () => join(app.getPath('userData'), 'window.json');
function loadState(): WinState {
  try {
    const s = parseWindowState(JSON.parse(readFileSync(stateFile(), 'utf8')) as unknown);
    // A window saved on a monitor that is no longer there opens on the main one.
    const visible = s.x !== undefined && s.y !== undefined && screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return s.x! + 100 > a.x && s.x! < a.x + a.width - 100 && s.y! >= a.y - 10 && s.y! < a.y + a.height - 100;
    });
    return visible ? s : { width: s.width, height: s.height, maximized: s.maximized, fullscreen: s.fullscreen };
  } catch {
    const a = screen.getPrimaryDisplay().workAreaSize;
    return { width: Math.min(1600, Math.round(a.width * 0.85)), height: Math.min(900, Math.round(a.height * 0.85)), fullscreen: true };
  }
}
function saveState(win: BrowserWindow) {
  const b = win.getNormalBounds();
  const s: WinState = { ...b, maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
  try { mkdirSync(app.getPath('userData'), { recursive: true }); writeFileSync(stateFile(), JSON.stringify(s)); } catch { /* read-only profile */ }
}

/** The language the game shows (its <html lang>), else the system's. */
async function langNow(wc: WebContents | undefined): Promise<Lang> {
  try {
    if (wc && !wc.isDestroyed()) {
      const l = langOf(await wc.executeJavaScript('document.documentElement.lang', true));
      // Remembered for the next launch: the loading screen shows before the page can tell its language.
      if (readCfg().lang !== l) writeCfg({ lang: l });
      return l;
    }
  } catch { /* page not ready */ }
  return startLang();
}
/** Language for the loading screen: the one the game showed last time, else the system's. */
function startLang(): Lang {
  const saved = readCfg().lang;
  return saved ? langOf(saved) : langOf(app.getPreferredSystemLanguages()[0] ?? app.getLocale());
}

// ---------------- the window ----------------
let win: BrowserWindow | null = null;
let quitting = false;
const bridge = desktopBridge(() => win, navigation);

function createWindow() {
  const st = loadState();
  win = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height,
    minWidth: 960,
    minHeight: 540,
    show: false,
    title: 'PokéBonk',
    backgroundColor: '#1a1630',
    icon: join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: DEVTOOLS,
    },
  });
  const w = win, wc = w.webContents;
  if (st.maximized) w.maximize();
  // The loading screen goes up at once (a local page), and the window shows with it: no blank window while
  // pokebonk.com answers. Without it (self-test), the window shows with the game's first paint.
  if (SPLASH) showSplash(w, startLang(), () => w.show());
  else w.once('ready-to-show', () => w.show());
  // Every load of the game (reload, recovery after a crash) gets the loading screen again, until its menu is up.
  wc.on('did-start-navigation', (d) => {
    if (!d.isMainFrame || d.isSameDocument || !sameSite(d.url)) return;
    stopBootWatch();
    if (SPLASH && !splash) showSplash(w, lang);
    if (splash) { splash.p = 0; splashSet(0.04, tr(splash.lang, 'connecting')); }
  });
  wc.on('dom-ready', () => { if (splash && sameSite(wc.getURL())) splashSet(0.15, tr(splash.lang, 'loadingGame')); watchBoot(w); });
  keepAwake(w);
  // Fullscreen is the window's, not the page's (the HTML Fullscreen API, 1.1.0 and before): Chromium takes a short Esc out of
  // the page's before the game sees it, and Electron never grants the Keyboard Lock that holds it back in the browser
  // («pulsan Esc y se sale de la pantalla completa», 2026-10-30). The window's ignores Esc, which reaches the game (pause,
  // close menus). The page learns of it through the bridge (preload.ts: `fullscreen()` and a `fullscreenchange` event).
  if (st.fullscreen) w.setFullScreen(true);
  // From the event, not isFullScreen(): on Windows it still says the old state while they fire.
  for (const on of [true, false]) w.on((on ? 'enter-full-screen' : 'leave-full-screen') as 'enter-full-screen', () => { if (!wc.isDestroyed()) wc.send('pb:fs', on); });
  const persistState = coalescedTask(() => { if (!w.isDestroyed()) saveState(w); });
  for (const ev of ['resize', 'move', 'enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize'] as const) w.on(ev as 'resize', persistState.schedule);
  w.on('close', persistState.flush);
  w.on('closed', () => { persistState.cancel(); hideSplash(w, false); win = null; });

  // The browser's user agent plus our tag (reports tell the client apart). Electron adds «PokéBonk/1.0.0 Electron/…»:
  // a non-ASCII name in an HTTP header, so out.
  wc.setUserAgent(`${wc.getUserAgent().replace(/ \S*Bonk\/\S+| Electron\/\S+/g, '')} PokeBonkDesktop/${app.getVersion()}`);
  wc.setVisualZoomLevelLimits(1, 1).catch(() => {});

  // Keys the browser used to handle: F11 fullscreen, F5/Ctrl+R reload (the game asks first during a run),
  // Ctrl+Shift+I developer tools only in development or with --devtools. No zoom (it blurs the pixel art).
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta, key = input.key.toLowerCase();
    if (input.key === 'F11' || (process.platform === 'darwin' && input.meta && input.control && key === 'f')) {
      e.preventDefault();
      setFullscreen(w, !w.isFullScreen());
    } else if (input.key === 'F5' || (ctrl && key === 'r')) { e.preventDefault(); wc.reload(); }
    else if (DEVTOOLS && (input.key === 'F12' || (ctrl && input.shift && key === 'i'))) { e.preventDefault(); wc.toggleDevTools(); }
    else if (ctrl && ['+', '-', '=', '0'].includes(key)) e.preventDefault();
  });

  // The right-click (or long press on a touch screen, as on the Steam Deck) menu Chromium has in a browser and Electron leaves out:
  // without it, on Linux there was no way to paste the name or the password with the mouse or the touch screen (report 17955).
  wc.on('context-menu', (_e, p) => {
    const items: Electron.MenuItemConstructorOptions[] = p.isEditable
      ? [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }]
      : p.selectionText ? [{ role: 'copy' }] : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window: w });
  });

  // Links to other sites (Discord, X, credits, legal pages elsewhere) open in the system browser, never in here.
  wc.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  const guardNavigation = (e: Electron.Event, url: string) => { if (!navigation.mayNavigate(url)) { e.preventDefault(); openOutside(url); } };
  wc.on('will-navigate', guardNavigation);
  wc.on('will-redirect', guardNavigation);
  wc.on('will-attach-webview', e => e.preventDefault());

  // Leaving during a run: the game's beforeunload asks, and Electron shows nothing by itself. Our own dialog.
  // The handler must answer at once (no await), so the game's language is kept up to date beforehand.
  let lang: Lang = startLang();
  const readLang = () => { void langNow(wc).then((l) => { lang = l; }); };
  wc.on('did-finish-load', readLang);
  w.on('focus', readLang);
  w.on('blur', readLang);
  wc.on('will-prevent-unload', (e) => {
    if (quitting) { e.preventDefault(); return; }
    const l = lang;
    const r = dialog.showMessageBoxSync(w, {
      type: 'question', title: 'PokéBonk', message: tr(l, 'quitTitle'), detail: tr(l, 'quitRun'),
      buttons: [tr(l, 'keep'), tr(l, 'quit')], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (r === 1) e.preventDefault(); // preventDefault on this event means «ignore the beforeunload and leave»
  });

  // No connection, server down, DNS: our own page with a retry instead of Chromium's error.
  wc.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (!isMain || code === -3 /* aborted: a navigation replaced it */ || url.startsWith('file:')) return;
    hideSplash(w);
    void showOffline(w, 'off');
  });
  // The page crashed or was killed (out of memory after hours of Survival): back to the game, which recovers the run.
  let crashes = 0;
  wc.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit' || quitting) return;
    if (++crashes <= 2) setTimeout(() => { if (!w.isDestroyed()) void w.loadURL(GAME_URL); }, 500);
    else { hideSplash(w); void showOffline(w, 'crash'); }
  });
  wc.on('unresponsive', () => { /* Chromium recovers by itself; a long frame (loading a zone) is not a hang */ });

  if (SELFTEST) selftest(w, SELFTEST);
  void w.loadURL(GAME_URL);
}

/**
 * In and out of the window's fullscreen. Leaving also leaves the page's, if a game from before 1.2.0's bridge asked for
 * it (its own button calls requestFullscreen): that one sits on top and the window's alone would not leave it.
 */
function setFullscreen(w: BrowserWindow, on: boolean) {
  if (!on) void w.webContents.executeJavaScript(`document.fullscreenElement && document.exitFullscreen().catch(() => {})`, true).catch(() => {});
  w.setFullScreen(on);
}

function openOutside(url: string) {
  try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') void shell.openExternal(u.toString()); } catch { /* not a URL */ }
}

async function showOffline(w: BrowserWindow, why: 'off' | 'crash') {
  if (w.isDestroyed()) return;
  const l = await langNow(undefined);
  const q = new URLSearchParams({
    title: tr(l, 'offTitle'), body: tr(l, why === 'crash' ? 'crashed' : 'offBody'), retry: tr(l, 'retry'), url: GAME_URL, lang: l,
  });
  await w.loadFile(join(__dirname, '..', 'static', 'offline.html'), { search: q.toString() }).catch(() => {});
}

// ---------------- loading screen (static/splash.html) ----------------
/**
 * A local page over the game, from the first frame until the game's main menu is up: one of the in-game captures
 * (static/splash/, a different one each launch), the wordmark, tips and a bar that follows the real load (connecting,
 * the page, then the game's own «Cargando Pokédex…» bar, read from its DOM). Not in the self-test (it screenshots the game).
 */
const SPLASH = !SELFTEST || flag('splash');
const BOOT_WATCH = { pollMs: 200, timeoutMs: 90_000, progressBase: 0.2, progressSpan: 0.72 } as const;
/** Captures of the game itself (art/source/desktop/captures, docs/ART.md): the four legendary shrines and a horde. */
let splash: { view: WebContentsView; lang: Lang; p: number; label: string; fit: () => void } | null = null;
let bootWatch: BootWatch | null = null;
function stopBootWatch() {
  const current = bootWatch;
  bootWatch = null;
  current?.cancel();
}

function showSplash(w: BrowserWindow, lang: Lang, onReady?: () => void) {
  if (splash || w.isDestroyed()) return;
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: DEVTOOLS, spellcheck: false } });
  view.setBackgroundColor('#1a1630');
  const fit = () => { const [cw, ch] = w.getContentSize(); view.setBounds({ x: 0, y: 0, width: cw, height: ch }); };
  fit();
  w.on('resize', fit);
  w.contentView.addChildView(view);
  splash = { view, lang, p: 0, label: '', fit };
  // A different illustration from last time.
  const last = readCfg().lastArt, pool = SPLASH_ART.filter((a) => a !== last), img = pool[Math.floor(Math.random() * pool.length)];
  writeCfg({ lastArt: img });
  const q = new URLSearchParams({ lang, img, tips: JSON.stringify(tips(lang)), tip: tr(lang, 'tip'), label: tr(lang, 'connecting'), ver: app.getVersion() });
  let shown = false;
  const ready = () => { if (!shown && !w.isDestroyed()) { shown = true; onReady?.(); } };
  view.webContents.once('did-finish-load', ready);
  setTimeout(ready, 1500);
  void view.webContents.loadFile(join(__dirname, '..', 'static', 'splash.html'), { search: q.toString() }).catch(ready);
}
/** Moves the bar (never back) and changes the line under the tip. */
function splashSet(p: number, label?: string) {
  if (!splash || p < splash.p) return;
  const nextLabel = label ?? splash.label;
  if (p === splash.p && nextLabel === splash.label) return;
  splash.p = p;
  splash.label = nextLabel;
  if (SELFTEST) selftestWork.splashWrites++;
  void splash.view.webContents.executeJavaScript(`window.pb && pb.set(${p.toFixed(3)}, ${JSON.stringify(nextLabel)})`).catch(() => {});
}
/** Fades the loading screen out and gives the keyboard back to the game. */
function hideSplash(w: BrowserWindow, fade = true) {
  stopBootWatch();
  const s = splash;
  if (!s) return;
  splash = null;
  const drop = () => {
    w.off('resize', s.fit);
    if (!w.isDestroyed()) { w.contentView.removeChildView(s.view); w.webContents.focus(); }
    if (!s.view.webContents.isDestroyed()) s.view.webContents.close();
  };
  if (!fade) return drop();
  void s.view.webContents.executeJavaScript('window.pb && pb.out()').catch(() => {});
  setTimeout(drop, 480);
}
/**
 * Follows the game's boot from its DOM (src/main.ts, App.boot): its `.loading` screen with the Pokédex bar, then the
 * first real screen (menu, login…). Read from the page, not told by it, so it works with any version of the game.
 * A loading screen that asks something (no connection, the GPU help, «Reintentar») is shown at once: it is the game talking.
 */
function watchBoot(w: BrowserWindow) {
  const wc = w.webContents;
  const observed = splash;
  if (!observed) return;
  stopBootWatch();
  let ended = false;
  const handle = startBootWatch({
    read: async (): Promise<BootObservation | null> => {
      if (SELFTEST) selftestWork.bootReads++;
      return await wc.executeJavaScript(`(() => {
        const ui = document.getElementById('ui');
        const ld = ui && ui.querySelector(':scope > .loading');
        if (!ld) return { screen: !!(ui && ui.querySelector(':scope > .screen')) };
        const bar = ld.querySelector('.bar'), fill = bar && bar.querySelector('i'), label = bar && bar.querySelector('b');
        const m = fill && /scaleX\\(([\\d.]+)\\)/.exec(fill.style.transform);
        return { p: m ? Number(m[1]) : 0, label: label ? label.textContent : '', asks: !bar || !!ld.querySelector('button, .gl-help, .panel') };
      })()`, true).catch(() => null);
    },
    isActive: () => splash === observed && !w.isDestroyed() && sameSite(wc.getURL()),
    onProgress: (p, label) => { if (splash === observed) splashSet(p, label); },
    onScreen: () => {
      splashSet(1, tr(observed.lang, 'starting'));
      // A navigation inside the fade resets the same splash object to 0.04; the old timer must not hide the new load.
      setTimeout(() => { if (splash === observed && splash.p >= 1) hideSplash(w); }, 350);
    },
    onAsks: () => { if (splash === observed) hideSplash(w); },
    onTimeout: () => { if (splash === observed) hideSplash(w); },
    now: Date.now,
    schedule: (task, ms) => setTimeout(task, ms),
    cancelTimer: (timer) => clearTimeout(timer),
    onEnd: () => { ended = true; bootWatch = null; },
    pollMs: BOOT_WATCH.pollMs,
    timeoutMs: BOOT_WATCH.timeoutMs,
    progressBase: BOOT_WATCH.progressBase,
    progressSpan: BOOT_WATCH.progressSpan,
  });
  // A watcher that finished during its first synchronous check must not be kept as the current owner.
  bootWatch = ended ? null : handle;
}

// ---------------- staying awake ----------------
/**
 * A gamepad doesn't count as input for the system: playing with one, the screen dimmed and turned off mid-run. While
 * the window is in front and not minimized, the display stays on (released as soon as it isn't).
 */
function keepAwake(w: BrowserWindow) {
  let id = -1;
  const sync = () => {
    const on = !w.isDestroyed() && w.isFocused() && !w.isMinimized() && w.isVisible();
    if (on && id < 0) id = powerSaveBlocker.start('prevent-display-sleep');
    else if (!on && id >= 0) { powerSaveBlocker.stop(id); id = -1; }
  };
  for (const ev of ['focus', 'blur', 'minimize', 'restore', 'show', 'hide'] as const) w.on(ev as 'focus', sync);
  w.on('closed', () => { if (id >= 0) powerSaveBlocker.stop(id); });
}

// ---------------- the GPU going wrong ----------------
/**
 * The GPU process crashing again and again (a driver that doesn't get along with ANGLE's default backend): Chromium
 * ends up drawing WebGL in software (about 10 fps) or black. Once per launch, after the third crash, the client offers
 * another backend and restarts with it.
 */
function watchGpu() {
  let crashes = 0, offered = false;
  app.on('child-process-gone', (_e, d) => {
    if (d.type !== 'GPU' || d.reason === 'clean-exit' || quitting || offered || ++crashes < 3 || !win) return;
    offered = true;
    const w = win, next = angleFallback(process.platform, launchCfg.angle === 'auto' ? (process.platform === 'win32' ? 'd3d11' : process.platform === 'darwin' ? 'metal' : 'gl') : launchCfg.angle);
    void langNow(w.webContents).then(async (l) => {
      const { response } = await dialog.showMessageBox(w, {
        type: 'warning', title: 'PokéBonk', message: tr(l, 'gpuTitle'), detail: tr(l, 'gpuBody', { b: ANGLE_NAMES[next] }),
        buttons: [tr(l, 'gpuTry'), tr(l, 'later')], defaultId: 0, cancelId: 1, noLink: true,
      });
      if (response === 0) { writeCfg(angleSelection(next)); app.relaunch(); w.close(); }
    });
  });
}

// ---------------- what the page may ask for ----------------
function permissions() {
  const allowed = new Set(['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write', 'media']);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, perm, cb, details) => cb(allowed.has(perm) && wc === win?.webContents && sameSite(wc.getURL()) && sameSite(details.requestingUrl)));
  ses.setPermissionCheckHandler((wc, perm, origin) => wc === win?.webContents && allowed.has(perm) && sameSite(origin));
}

// ---------------- the page's bridge (preload.ts) ----------------
/**
 * Ajustes → Pantalla (src/ui/menus.ts, only in the client): window or fullscreen, the window's size, the monitor and
 * V-Sync. Fullscreen is the window's (setFullscreen), so Esc never leaves it.
 */
type DisplayState = {
  mode: 'fullscreen' | 'window';
  /** 'max', a preset 'WxH' (content size) or 'custom' (dragged by hand). */
  size: string;
  /** The presets that fit the monitor the window is on. */
  sizes: string[];
  monitor: number;
  monitors: { label: string; primary: boolean }[];
  vsync: boolean;
  /** V-Sync after a restart (differs from `vsync` until the client is restarted). */
  vsyncNext: boolean;
  /** Graphics backend (Motor gráfico): the running one, the one after a restart and the ones this system offers. */
  angle: Angle;
  angleNext: Angle;
  angles: Angle[];
  /** Discord Rich Presence on (1.4.0; see discord.ts). */
  discord: boolean;
};
const SIZES = [[1280, 720], [1600, 900], [1920, 1080], [2560, 1440], [3200, 1800], [3840, 2160]];
const displays = () => [...screen.getAllDisplays()].sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
function displayState(w: BrowserWindow): DisplayState {
  const cfg = readCfg();
  const list = displays(), on = screen.getDisplayMatching(w.getBounds()), primary = screen.getPrimaryDisplay().id;
  // Sizes are real pixels (what players know: 1920×1080), the window works in scaled ones (125 % on many laptops).
  const k = on.scaleFactor, wa = on.workAreaSize, [cw, ch] = w.getContentSize().map((v) => Math.round(v * k));
  const sizes = SIZES.filter(([sw, sh]) => sw / k <= wa.width && sh / k <= wa.height - 40).map(([sw, sh]) => `${sw}x${sh}`);
  const preset = sizes.find((v) => { const [sw, sh] = v.split('x').map(Number); return Math.abs(sw - cw) <= 2 && Math.abs(sh - ch) <= 2; });
  return {
    mode: w.isFullScreen() ? 'fullscreen' : 'window',
    size: w.isMaximized() ? 'max' : preset ?? 'custom',
    sizes,
    monitor: Math.max(0, list.findIndex((d) => d.id === on.id)),
    monitors: list.map((d) => ({
      label: `${Math.round(d.size.width * d.scaleFactor)}×${Math.round(d.size.height * d.scaleFactor)}${d.displayFrequency ? ` · ${Math.round(d.displayFrequency)} Hz` : ''}`,
      primary: d.id === primary,
    })),
    vsync: launchCfg.vsync,
    vsyncNext: cfg.vsync,
    angle: launchCfg.angle,
    angleNext: cfg.angle,
    angles: ANGLES,
    discord: cfg.discord,
  };
}
/** Resolves once the window has left (or entered) fullscreen, or after 1.5 s. */
const fsSettled = (w: BrowserWindow, on: boolean) => new Promise<void>((res) => {
  if (w.isFullScreen() === on) return res();
  const ev = (on ? 'enter-full-screen' : 'leave-full-screen') as 'enter-full-screen';
  const done = () => { clearTimeout(t); w.off(ev, done); setTimeout(res, 150); };
  const t = setTimeout(done, 1500);
  w.once(ev, done);
});
async function setDisplay(w: BrowserWindow, p: DisplayPatch) {
  const cfg: Partial<ClientCfg> = {};
  if (p.discord !== undefined) cfg.discord = p.discord;
  if (p.vsync !== undefined) cfg.vsync = p.vsync;
  if (p.angle !== undefined) Object.assign(cfg, angleSelection(p.angle));
  if (Object.keys(cfg).length) writeCfg(cfg);
  if (p.discord !== undefined) presence.enable(p.discord);
  if (p.monitor !== undefined) {
    const d = displays()[p.monitor];
    if (d && d.id !== screen.getDisplayMatching(w.getBounds()).id) {
      const wasFs = w.isFullScreen();
      if (wasFs) { setFullscreen(w, false); await fsSettled(w, false); }
      if (w.isDestroyed()) return null;
      if (w.isMaximized()) w.unmaximize();
      const a = d.workArea, [ow, oh] = w.getSize(), ww = Math.min(ow, a.width), hh = Math.min(oh, a.height);
      w.setBounds({ x: a.x + Math.round((a.width - ww) / 2), y: a.y + Math.round((a.height - hh) / 2), width: ww, height: hh });
      if (wasFs) { setFullscreen(w, true); await fsSettled(w, true); }
    }
  }
  if (w.isDestroyed()) return null;
  if (p.mode === 'fullscreen') { setFullscreen(w, true); await fsSettled(w, true); }
  if (w.isDestroyed()) return null;
  if (p.mode === 'window' || p.size) {
    setFullscreen(w, false); await fsSettled(w, false);
  }
  if (w.isDestroyed()) return null;
  if (p.size === 'max') w.maximize();
  else if (p.size && /^\d+x\d+$/.test(p.size)) {
    const [sw, sh] = p.size.split('x').map(Number), k = screen.getDisplayMatching(w.getBounds()).scaleFactor;
    if (w.isMaximized()) w.unmaximize();
    w.setContentSize(Math.round(sw / k), Math.round(sh / k));
    w.center();
  }
  saveState(w);
  return displayState(w);
}
bridge.handle('pb:display', () => (win ? displayState(win) : null));
// Serialize display transitions: monitor/fullscreen operations must not interleave.
let displayQueue: Promise<unknown> = Promise.resolve();
bridge.handle('pb:setDisplay', value => {
  const patch = parseDisplayPatch(value ?? {}, ANGLES), target = win;
  const next = displayQueue.then(() => target && !target.isDestroyed() ? setDisplay(target, patch) : null);
  displayQueue = next.catch(error => console.warn('[display]', error));
  return next;
});
bridge.on('pb:relaunch', () => { app.relaunch(); win?.close(); });
bridge.fullscreen();
bridge.on('pb:quit', () => { win?.close(); });
bridge.on('pb:retry', () => { if (win && !win.isDestroyed()) void win.loadURL(GAME_URL); }, true);

// ---------------- Discord Rich Presence (discord.ts) ----------------
/**
 * «Jugando a PokéBonk» from launch, with the logo, the time played and a «Jugar gratis» button for friends. The game adds what is
 * going on (`pokebonkDesktop.presence`, src/core/desktop.ts): menu, the Pokémon and zone of the run, the minute. Images only from the
 * game's own site; texts cut to Discord's 128 characters.
 */
const presence = new DiscordPresence(process.env.POKEBONK_DISCORD_ID ?? distribution.discordAppId);
const launchedAt = Date.now();
const SITE = 'https://pokebonk.com';
function baseActivity(l: Lang): Activity {
  return { start: launchedAt, largeImage: `${SITE}/assets/ui/desktop/app.png`, largeText: 'PokéBonk', buttons: [{ label: tr(l, 'rpcPlay'), url: SITE }] };
}
const clean = (v: unknown) => (typeof v === 'string' && v.trim().length >= 2 ? v.trim().slice(0, 128) : undefined);
const img = (v: unknown) => { try { const u = new URL(String(v)); return u.protocol === 'https:' && (u.hostname === 'pokebonk.com' || u.hostname.endsWith('.pokebonk.com')) ? u.toString() : undefined; } catch { return undefined; } };
bridge.on('pb:presence', p => {
  if (!win) return;
  void langNow(win.webContents).then((l) => {
    const a = baseActivity(l);
    if (isRecord(p)) {
      a.details = clean(p.details);
      a.state = clean(p.state);
      if (typeof p.start === 'number' && p.start > 1.6e12 && p.start <= Date.now() + 60_000) a.start = Math.round(p.start);
      a.largeImage = img(p.largeImage) ?? a.largeImage;
      a.largeText = clean(p.largeText) ?? a.largeText;
      a.smallImage = img(p.smallImage);
      a.smallText = a.smallImage ? clean(p.smallText) : undefined;
    }
    presence.set(a);
  });
});

// ---------------- client updates ----------------
/**
 * The game updates by itself (it is the website). The shell updates by itself too from 1.4.0 where it can (updater.ts: Windows setup and
 * AppImage), installing when the game closes; the game's bar offers «Reiniciar» once it is downloaded. Elsewhere (macOS, portable,
 * .deb) the GAME says there is a new download (src/ui/update.ts, `checkDesktopUpdate`, from `/desktop.json`).
 */

let splashGoneMs: number | null = null;
// ---------------- self-test (`--selftest=<dir>`): GPU report and a screenshot, then quit ----------------
/** The loading screen's own DOM (`--splash`): proof that static/splash.html ran its compiled script and got its query. */
async function readSplashPage(): Promise<unknown> {
  const view = splash?.view;
  if (!view || view.webContents.isDestroyed()) return null;
  return view.webContents.executeJavaScript(`(() => {
    const byId = (id) => document.getElementById(id);
    return { bridge: typeof window.pb === 'object', lang: document.documentElement.lang,
      ver: byId('ver')?.textContent ?? null, label: byId('label')?.textContent ?? null,
      tipLabel: byId('tipLabel')?.textContent ?? null, tip: byId('tipText')?.textContent ?? null,
      tipHidden: byId('tip')?.hidden ?? null, bar: byId('fill')?.style.transform ?? null,
      revealed: document.body.classList.contains('in') };
  })()`, true).catch(() => null);
}

/**
 * The screenshot is a diagnostic aside: the report carries everything the smoke check reads. A runner whose viz
 * backend cannot composite (macOS CI: `UnknownVizError`) rejects `capturePage`, and the report is already on disk.
 */
async function captureScreen(w: BrowserWindow, file: string): Promise<void> {
  try {
    writeFileSync(file, (await w.webContents.capturePage()).toPNG());
  } catch (error) {
    console.warn('[selftest] could not write ' + file, error);
  }
}

function selftest(w: BrowserWindow, dir: string) {
  mkdirSync(dir, { recursive: true });
  // With --splash: the loading screen at 0.6, 2 and 4 s (splash-*.png) and how long it took to give way to the menu.
  const t0 = Date.now();
  const metrics: { atMs: number; contents: number; processes: Electron.ProcessMetric[] }[] = [];
  const sample = (): void => {
    if (metrics.length >= SELFTEST_METRICS.maxSamples) return;
    metrics.push({ atMs: Date.now() - t0, contents: webContents.getAllWebContents().length, processes: app.getAppMetrics() });
  };
  const metricsTimer = flag('selftest-metrics') ? setInterval(sample, SELFTEST_METRICS.intervalMs) : undefined;
  if (metricsTimer !== undefined) sample();
  w.once('closed', () => clearInterval(metricsTimer));
  // What the page did, in order: the report carries it, and it is all a timed-out run has to show for itself.
  const note = (event: string, detail = '') => { selftestLog.push((Date.now() - t0) + 'ms ' + event + (detail ? ' (' + detail + ')' : '')); };
  const wc = w.webContents;
  wc.on('did-start-loading', () => note('start-loading'));
  wc.on('dom-ready', () => note('dom-ready'));
  wc.on('did-finish-load', () => note('finish-load'));
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => note('fail-load', code + ' ' + desc + (isMain ? '' : ' (sub frame)') + ' ' + url));
  wc.on('render-process-gone', (_e, d) => note('render-process-gone', d.reason));
  if (SPLASH) for (const ms of [600, 2000, 4000]) setTimeout(() => {
    void splash?.view.webContents.capturePage().then((img) => writeFileSync(join(dir, `splash-${ms}.png`), img.toPNG())).catch(() => {});
  }, ms);
  const gone = setInterval(() => { if (!splash) { clearInterval(gone); splashGoneMs = Date.now() - t0; } }, 50);
  /** Builds the report, then ends the client. A rejection in here must never leave the process running. */
  const finish = async (): Promise<void> => {
    const webgl = await w.webContents.executeJavaScript(`(() => {
      const gl = document.createElement('canvas').getContext('webgl2', { powerPreference: 'high-performance' });
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      return { available: !!gl, renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null, ua: navigator.userAgent,
        desktop: typeof pokebonkDesktop === 'object' ? Object.keys(pokebonkDesktop).join(',') + ' ' + pokebonkDesktop.version + ' ' + pokebonkDesktop.platform : null, lang: document.documentElement.lang,
        screen: innerWidth + 'x' + innerHeight + '@' + devicePixelRatio, keyboardLock: !!(navigator.keyboard && navigator.keyboard.lock) };
    })()`, true).catch((e) => ({ error: String(e) }));
    // `--selftest-js=<file>`: an async function body run in the page (with `npm run dev`, window.pokebonk is the App).
    const js = arg('selftest-js');
    const script = js ? await w.webContents.executeJavaScript(`(async () => { ${readFileSync(js, 'utf8')} })()`, true).catch((e) => ({ error: String(e) })) : undefined;
    clearInterval(metricsTimer);
    if (metricsTimer !== undefined) sample();
    const graphics = {
      angle: launchCfg.angle,
      // What the client itself asked for: null on Automatic, which appends no switch at all. `useAngleSwitch` below is the
      // switch on the browser process's command line, so a missing one there can be told apart from Automatic.
      angleSwitch: launchCfg.angle === 'auto' ? null : launchCfg.angle,
      useAngleSwitch: app.commandLine.getSwitchValue('use-angle') || null,
      linux: process.platform === 'linux' ? {
        driPrime: process.env.DRI_PRIME ?? null,
        // What the launching shell had: null means absent; both absent and empty values are defaulted to 1 by the client.
        driPrimeInherited: inheritedDriPrime,
        sessionType: process.env.XDG_SESSION_TYPE ?? null,
        ozonePlatformSwitch: app.commandLine.getSwitchValue('ozone-platform') || null,
      } : null,
    };
    const report = { splashGoneMs, splashPage: await readSplashPage(), script, version: app.getVersion(), noSandbox: app.commandLine.hasSwitch('no-sandbox'), electron: process.versions.electron, chrome: process.versions.chrome, url: w.webContents.getURL(), graphics,
      gpuFeatures: app.getGPUFeatureStatus(), gpu: await app.getGPUInfo('complete').then((g: any) => ({ active: g.gpuDevice?.find((d: any) => d.active)?.deviceString, gl: g.auxAttributes?.glImplementationParts })).catch(() => null), webgl };
    const measurements = metricsTimer === undefined ? undefined : {
      samples: metrics, capped: metrics.length >= SELFTEST_METRICS.maxSamples, work: selftestWork,
    };
    const loaded = { loaded: true, events: selftestLog, measurements, ...report };
    if (selftestDeadline) clearTimeout(selftestDeadline);
    selftestDeadline = undefined;
    writeFileSync(join(dir, 'report.json'), JSON.stringify(loaded, null, 2));
    await captureScreen(w, join(dir, 'screen.png'));
    quitting = true;
    app.exit(0);
  };
  w.webContents.once('did-finish-load', () => setTimeout(() => {
    void finish().catch((error: unknown) => {
      // Without this exit the client kept retrying its offline page for minutes after the harness gave up.
      console.error('[selftest] the report could not be completed', error);
      quitting = true;
      app.exit(4);
    });
  }, Number(arg('selftest-wait') ?? 12000)));
}

// ---------------- app ----------------
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('will-quit', () => presence.enable(false));
app.on('window-all-closed', () => app.quit());
app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    // macOS keeps an app menu (Cmd+Q, copy and paste in the name fields, fullscreen).
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { label: 'View', submenu: [{ role: 'togglefullscreen' }] }, { role: 'windowMenu' }]));
  } else Menu.setApplicationMenu(null);
  permissions();
  if (!SELFTEST) watchGpu();
  createWindow();
  if (!SELFTEST) {
    setTimeout(angleTrialOk, 25000).unref?.();
    presence.set(baseActivity(startLang()));
    presence.enable(readCfg().discord);
    startUpdater(() => win, () => { quitting = true; }, bridge, distribution.updates);
  }
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
