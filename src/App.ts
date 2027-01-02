import { HomeScreen } from "./home/HomeScreen";
import type { Levels } from "./sim/levels";
import { SetupScreen, SetupValues, runGrid } from "./setup/SetupScreen";
import { SynopticSetup, startSynoptic, cloneSynoptic } from "./sim/synoptic";
import type { DrawnFront, MapPoint } from "./sim/synoptic";
import {
  copyFullVolumeToDisplay,
  getVolumeDisplayCaps,
  Grid3D,
  gridFromExtentAndResolution,
  setVolumeDisplayCaps,
} from "./sim/Grid3D";
import { clearing, halfGoneIn, setClearing } from "./sim/clearing";
import { setSingleCell, singleCellFits } from "./sim/singleCell";
import { pictureInterval, pictureOwed, stepLength } from "./sim/pacing";
import { LiveMeta } from "./sim/LiveMeta";
import type { LightningKind, LightningStrike } from "./sim/FluidSolver";
import { FlashSpawner } from "./sim/flashSpawn";
import { drawStrength } from "./sim/stormCharacter";
import type { SimBackend } from "./sim/SimBackend";
import { LiveBridge, LiveState } from "./sim/LiveBridge";
import { CloudRainRenderer } from "./render/CloudRainRenderer";
import { Radar2DView } from "./render/Radar2DView";
import { SoundingCreator } from "./skewt/creator";
import { SynopticEditor } from "./setup/SynopticEditor";
import { defaultSounding, SoundingLevel } from "./sim/thermo";
import {
  cloneBoundarySoundings,
  defaultBoundarySoundings,
  type BoundarySoundingSetup,
  type DomainEdge,
} from "./sim/boundarySoundings";
import {
  bindSoundingFeed,
  defaultSoundingFeed,
  edgeListLabel,
  soundingFeedMarkup,
} from "./setup/SoundingFeedControls";
import {
  DAY_LENGTHS,
  DEFAULT_DAY_LENGTH,
  dayLengthIndex,
  diurnalSpeedFor,
  formatSolarClock,
  solarHourAt,
  sunDirection,
  type RadiationOptions,
} from "./sim/SurfaceRadiation";
import { MAP_PRODUCTS, MapProductId, paintLegend } from "./sim/mapProducts";
import { MILD, type LandClimate } from "./render/land/LandMap";
import { FrameStore } from "./sim/FrameStore";
import { asSimSpeed, downloadSave, parseSave, saveFile, SIM_SPEEDS, StormforgeSave } from "./sim/SaveFile";
import type { SimSpeed } from "./sim/SaveFile";
import { asPace, type RepairPace } from "./town/harm";
import {
  getAdvanced,
  getToggles,
  mountAdvancedSettingsUI,
  replaceAdvanced,
  replaceToggles,
  setAdvanced,
  setToggles,
  type AdvancedToggles,
  type AdvancedValues,
} from "./sim/AdvancedSettings";
import { efClass, type TornadoReport } from "./sim/tornado";
import { nestGrid, landIsPainted, normalizeNest, type NestRect, type SurfaceSpec } from "./sim/surface";
import { drawMapBase, drawViewer } from "./render/spotMap";
import { ConditionsCard, compass } from "./render/ConditionsCard";
import { FIELD_INFO, SWATH_COLORS } from "./render/fields";
import type { AirRequest, AirSample } from "./sim/pointAir";
import { StirPanel, stirAction, type ToolScene, type ToolUse } from "./render/StirPanel";
import { BUBBLE_RADIUS_FRAC, type MapSpot } from "./sim/InitFromSounding";
import type { OverlayField } from "./render/fields";
import { clampLat, worldObstacle, wrapLon, type Area } from "./synoptic/area";
import { DEFAULT_KM } from "./synoptic/grids";
import { readWorld, SynopticModel, type SavedWorld, type StormSun } from "./synoptic/SynopticModel";
import { SynopticPanel } from "./synoptic/SynopticPanel";
import type { LargeScaleFrame } from "./sim/largeScale";

type SessionMode = "live" | "batching" | "playback";

/** Said when a test tornado is asked for while the switch is off. */
const TORNADOES_OFF = "Tornadoes are switched off";

/** What the browser tab says outside a run. */
const HOME_TITLE = document.title;

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** True when two front polylines are the same line. */
function samePoints(a: MapPoint[], b: MapPoint[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].x - b[i].x) > 1e-6) return false;
    if (Math.abs(a[i].y - b[i].y) > 1e-6) return false;
  }
  return true;
}

export class App {
  private home: HomeScreen;
  private setup: SetupScreen;
  private simScreen: HTMLElement;
  private viewport: HTMLElement;
  private statsEl: HTMLElement;
  private panelTitle: HTMLElement | null = null;
  private panelDesc: HTMLElement | null = null;
  private renderer: CloudRainRenderer | null = null;
  /** A 3D view made ahead of time, so its shaders are built before Start is pressed. */
  private spareView: CloudRainRenderer | null = null;
  private radar2d: Radar2DView | null = null;
  private solver: SimBackend | null = null;
  private creator: SoundingCreator | null = null;
  /** Front editor inside the running simulation. */
  private frontEditor: SynopticEditor | null = null;
  private frontsApplyTimer = 0;
  private sounding: SoundingLevel[] = defaultSounding(12000, 41);
  /** Soundings currently feeding each domain edge. */
  private boundaries: BoundarySoundingSetup = defaultBoundarySoundings(
    this.sounding,
  );
  private soundingFeed: ReturnType<typeof bindSoundingFeed> | null = null;
  /** Edge currently loaded in the sounding editor, if exactly one is selected. */
  private loadedBoundaryEdge: DomainEdge | null = null;
  private bubbleStrength = 3;
  /** The hands-on tools of the running simulation. */
  private tools!: StirPanel;
  private paused = false;
  /** Freeze sun/clock only; simulation keeps running. */
  private clockPaused = false;
  private lightningFreq = 1;
  private advancedSync: { syncFromStore: () => void } | null = null;
  private raf = 0;
  private lastTs = 0;
  private runName = "Stormforge Run";
  private scrubbingSolar = false;
  private showClouds = true;
  /** 3D radar plane in the Three.js viewport. */
  private showRadar3d = false;
  /** Full 2D map overlay (refl / doppler / cape / tsfc). */
  private showRadar2d = false;
  /** Surface wind arrow mesh / 2D overlay (live fields only). */
  private showSurfaceWinds = false;
  /** Rain/snow particles in the 3D view. */
  private showDroplets = true;
  /** Walk pace, sound and speaker-safe bass; kept here so a new renderer picks them up. */
  private walkPace = false;
  private soundOn = false;
  private speakerSafe = true;
  private soundVolume = 0.75;
  private wxHudMs = 0;
  /** Temperature, moisture and wind where the viewer stands. */
  private readonly conditions = new ConditionsCard();
  /** The last answer for it, and when and where it was asked for. */
  private air: AirSample | null = null;
  private airAsk = { at: 0, xn: -1, yn: -1, agl: 0 };
  /** The storm changed while the run was paused, so the picture has to be fetched once. */
  private heldStale = false;
  /** The layers that were last fetched while paused. */
  private heldLayers = "";
  private noteTimer = 0;
  /** Accumulated precip swath on the ground. */
  private showSwath = false;
  /** Cold-pool shade on the ground. */
  private showColdPool = false;
  /** Synoptic front lines in the 3D view. */
  private showFronts3d = true;
  /** Mesocyclone vortex rings. */
  /** Storms harm trees and ground. */
  private showDamage = false;
  /** The user has used the switch; until then it goes on by itself for a run with a city. */
  private damageChosen = false;
  private repairs: RepairPace = "fast";
  private townNewsMs = 0;
  private tornadoLogKey = "";
  /** Domain Galilean frame follows estimated storm motion. */
  private followStorm = false;
  /** Single-cell mode (singleCell.ts). */
  private singleCell = false;
  /** Part of the painted map that the 3D view shows; null for all of it. */
  private landPart: NestRect | null = null;
  /** Until when to say why no tornado was made, ms. */
  private tornadoRefusedUntil = 0;
  /** 3D scalar field overlay mode. */
  private fieldMode: OverlayField = "off";
  private mapProduct: MapProductId = "refl";
  /** Last sim-time bucket written into the live 2D map / radar plane. */
  private mapBucket = -1;
  private mapPackedProduct: MapProductId | null = null;
  /** When the closed maps want their next picture. */
  private closedMapDue = 0;
  private sessionMode: SessionMode = "live";
  private frameStore: FrameStore | null = null;
  private playbackIndex = 0;
  private playbackPlaying = false;
  private playbackSpeed = 1;
  /** Sim seconds per wall second. 1 is realtime. Lightning flashes at every speed. */
  private simSpeed: SimSpeed = 40;
  /** Live physics, off the render thread. */
  private live: LiveBridge | null = null;
  private liveDebt = 0;
  /** When the worker was last given work, ms. */
  private liveFedAt = 0;
  /** Storm seconds simulated since the last picture was asked for. */
  private liveSinceView = 0;
  private liveVolumeAsk = 0;
  /** Last time the drops asked for the sim's wind (ms). */
  private liveRainWindAsk = 0;
  /** Last time we asked the worker for surface winds (ms). */
  private liveWindsAsk = 0;
  private liveWindStride = 0;
  /** Last time swath, cold pool, field, and vortex were packed (ms). */
  private liveOverlayAsk = 0;
  /** Wall seconds owed to lightning since the last flash roll. */
  private lightningWall = 0;
  /** Wall window used for the in-flight flash roll. */
  private lightningWindow = 0.05;
  /** Last time a worker publish arrived, for strike delay span. */
  private lastStrikePublishAt = 0;
  /** Strikes waiting to appear on a later display frame. */
  private pendingStrikes: { hit: LightningStrike; at: number }[] = [];
  /** Storm columns that can flash on any display frame. */
  private readonly flashes = new FlashSpawner();
  /** Last worker message, so a view pack sits between physics steps. */
  private liveLastKind: "" | "step" | "view" | "flash" = "";
  /** A cloud volume has come back from the worker at least once. */
  private liveVolumeSeen = false;
  private liveRetry = 0;
  private livePayload: Parameters<LiveBridge["rebuild"]>[0] | null = null;
  /** Last probe/section edit already sampled while the run was paused. */
  private inspectSentGen = -1;
  private liveDth: number | null = null;
  private liveCloud: { cloudMax: number; rainMax: number; cloudMass: number } | null = null;
  /** Last nest display grid key applied to the 3D renderer (nx×ny×extent). */
  private liveNestGridKey = "";
  /** Grid the current strike indices belong to. Nest child when one is running. */
  private liveStrikeGrid: {
    nx: number;
    ny: number;
    xExtent: number;
    yExtent: number;
    zTop: number;
    lv: Levels;
  } | null = null;
  private outputIntervalSec = 5;
  private batchCancel = false;
  /** The recording stopped with an error and waits to be closed. */
  private batchFailed = false;
  private pendingSetup: SetupValues | null = null;
  private synoptic: SynopticSetup = startSynoptic();
  /** Where the fronts are in the running simulation (they move with the air). */
  private simFronts: DrawnFront[] = [];
  /** The pattern the front editor last handed over, before merging. */
  private lastEditorSetup: SynopticSetup | null = null;
  /** The synoptic model. Setup and the running simulation share it. */
  private readonly model = new SynopticModel();
  private worldPanel: SynopticPanel | null = null;
  /** The running simulation follows the synoptic model. */
  private worldOn = false;
  /** Place of the area at storm time 0. */
  private worldPlace = { lon: 150, lat: -34 };
  /** Goes up with every start and switch, so that a late answer is dropped. */
  private worldAsk = 0;
  private worldReach = 0;
  /** The model was on: what is drawn stays out until it is applied again. */
  private frontsHeld = false;
  private playbackAccumMs = 0;
  /** Pending save to apply after the new run mounts (for load-save flow). */
  private pendingLoadSave: StormforgeSave | null = null;

  constructor(private host: HTMLElement) {
    this.host.innerHTML = "";
    this.home = new HomeScreen(() => this.enterSetup());
    this.setup = new SetupScreen((v) => void this.startRun(v), this.model);
    this.model.listen(() => {
      if (this.worldOn && this.model.failed) this.leaveWorld();
    });
    this.setup.hide();
    this.host.appendChild(this.home.root);
    this.host.appendChild(this.setup.root);

    this.simScreen = document.createElement("div");
    this.simScreen.id = "sim-screen";
    this.simScreen.className = "screen";
    this.simScreen.innerHTML = `
      <header class="sim-bar" aria-label="Simulation toolbar">
        <button type="button" id="btn-menu" class="sim-bar__back" title="Leave the simulation and return to setup">
          <svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3L5 8l5 5"/></svg>Setup
        </button>
        <div class="sim-bar__run">
          <strong id="sim-run">Stormforge Run</strong>
          <button type="button" id="sun-clock" class="sun-clock" title="Open sun controls">15:00:00 · day</button>
        </div>
        <div class="seg sim-bar__views" role="group" aria-label="View">
          <button type="button" id="btn-view3d" class="active" aria-pressed="true" title="3D view (M switches)">3D</button>
          <button type="button" id="btn-radar2d" aria-pressed="false" title="2D maps (M switches)">Maps</button>
        </div>
        <div class="sim-bar__transport">
          <button type="button" id="btn-pause" title="Pause / resume simulation time (Space)">Pause</button>
          <label
            class="sim-speed"
            title="How fast simulation time advances relative to the wall clock. Steps stay small at every speed, so a speed this computer cannot hold runs slower instead of skipping ahead."
          >
            <span>Speed</span>
                <select id="sim-speed">
                  <option value="1">Real time</option>
                  <option value="5">5×</option>
                  <option value="15">15×</option>
                  <option value="40" selected>40×</option>
                  <option value="75">75×</option>
                  <option value="100">100×</option>
                  <option value="250">250×</option>
                  <option value="1000">1,000×</option>
                  <option value="5000">5,000×</option>
                </select>
          </label>
          <button type="button" id="btn-tools" title="Change the weather by hand: heat, cold, wind, lightning and more (T)">Tools</button>
          <button type="button" id="btn-reset" title="Start this run again from the current sounding">Restart</button>
        </div>
        <div class="sim-bar__panels">
          <button type="button" id="btn-world" aria-expanded="false" aria-controls="world-drawer" title="The highs, lows and fronts around this run">Synoptic model</button>
          <button type="button" id="btn-open-sounding" aria-expanded="false" title="Edit the sounding and fronts while the run continues">Sounding</button>
          <button type="button" id="btn-sim-menu" aria-expanded="false" aria-controls="sim-menu">Settings</button>
        </div>
      </header>
      <div class="sim-body">
        <div id="viewport">
          <details class="sim-layers" open aria-label="View controls">
            <summary>Layers</summary>
            <div class="sim-layers__body">
              <h3>Sky</h3>
              <button type="button" id="btn-clouds" class="sf-chip active" title="3D cloud volume">Clouds</button>
              <button type="button" id="btn-droplets" class="sf-chip active" title="Rain and snow particles">Rain and snow</button>
              <button type="button" id="btn-tornadoes" class="sf-chip active" title="Rotating storms can make tornadoes. Off ends them at once, and they no longer act on the storm">Tornadoes</button>
              <label class="sim-layers__field" title="Slowly removes middle and high cloud over the whole map, from about 2 km above the ground up. Low cloud, rain and the updrafts of storms stay.">
                <span>Clear upper clouds: <output id="clearing-val">off</output></span>
                <input id="rng-clearing" type="range" min="0" max="1" step="0.01" value="0" />
              </label>
              <h3>Ground</h3>
              <button type="button" id="btn-damage" class="sf-chip" aria-pressed="false" title="Storms harm the land: wind strips, breaks and uproots trees, hail shreds their leaves, and tornadoes tear off bark and scour the ground. In cities, buildings break and suburbs lose power. Turn off to make everything whole again.">Damage</button>
              <label class="sim-layers__field hidden" id="repairs-field" title="Storm time a city needs until the power is back and the worst broken buildings stand again">
                <span>City repairs</span>
                <select id="sel-repairs">
                  <option value="fast" selected>Fast: about an hour</option>
                  <option value="day">Within a day</option>
                  <option value="real">Realistic: days to months</option>
                  <option value="never">Never</option>
                </select>
              </label>
              <button type="button" id="btn-radar3d" class="sf-chip" title="Radar plane in the 3D view">Radar</button>
              <button type="button" id="btn-winds" class="sf-chip" title="Surface wind arrows">Wind arrows</button>
              <button type="button" id="btn-swath" class="sf-chip" title="Accumulated precipitation swath">Rain swath</button>
              <button type="button" id="btn-coldpool" class="sf-chip" title="Cold-pool shade">Cold pool</button>
              <label class="sim-layers__field" title="3D scalar field overlay">
                <span>3D field</span>
                <select id="sel-field">
                  <option value="off" selected>Off</option>
                  <option value="updraft">Updraft</option>
                  <option value="theta">Temperature anomaly (θ′)</option>
                  <option value="moisture">Humidity</option>
                  <option value="vorticity">Vorticity</option>
                  <option value="coldpool">Cold pool</option>
                </select>
              </label>
              <h3>Storms</h3>
              <button type="button" id="btn-single-cell" class="sf-chip" aria-pressed="false" title="Only one storm can exist at a time. Other clouds stay small until it has died or left the map.">Single cell</button>
              <h3>Camera</h3>
              <button type="button" id="btn-follow-storm" class="sf-chip" title="Move the domain with the storm so it stays in view">Follow storm</button>
              <button type="button" id="btn-teleport" class="sf-chip" title="Open the map and click to move">Teleport</button>
              <button type="button" id="btn-walk" class="sf-chip" title="Slow walking pace with footsteps, to get right up close to the rain. Shift jogs. (F)">Walk pace</button>
              <button type="button" id="btn-to-rain" class="sf-chip" title="Drop to the ground at the heaviest rain in the domain">Go to rain</button>
              <button type="button" id="btn-to-tornado" class="sf-chip" title="Stand about 2 km from the strongest tornado, facing it" disabled>Go to tornado</button>
              <h3>Screen</h3>
              <button type="button" id="btn-conditions" class="sf-chip" title="Temperature, dewpoint, wind and pressure where you are (C)">Conditions</button>
              <button type="button" id="btn-hide-ui" class="sf-chip" title="Clear everything off the view (H)">Hide panels</button>
              <button type="button" id="btn-picture" class="sf-chip" title="Save what you see as a picture, without the panels (P)">Save picture</button>
              <button type="button" id="btn-keys" class="sf-chip" title="List of keyboard shortcuts (?)">Keys</button>
              <h3>Sound</h3>
              <button type="button" id="btn-sound" class="sf-chip" title="Rain, wind, hail, thunder, tornadoes and the sounds of the country and town, made live from the weather (N)">Sound</button>
              <button type="button" id="btn-speaker-safe" class="sf-chip active" title="Keeps deep bass and sharp peaks away from small speakers and gusts gentler, so they do not crackle or cut out. Turn off for headphones or a subwoofer.">Speaker-safe bass</button>
              <label class="sim-layers__field" title="Sound volume">
                <span>Volume</span>
                <input type="range" id="rng-volume" min="0" max="100" value="75" />
              </label>
            </div>
          </details>
          <div class="sim-status" id="viewport-hint">
            <span id="look-hint">Drag to look · WASD to move · ? for keys</span>
            <span id="player-where">0.0 km E · 0.0 km N · 2 m</span>
            <span id="wx-hud" class="wx-hud"></span>
            <span id="tornado-hud" class="wx-hud wx-hud--tornado" hidden></span>
            <span id="town-hud" class="wx-hud" role="status" hidden></span>
            <span id="thunder-hud" class="wx-hud wx-hud--thunder" hidden></span>
          </div>
          <div class="crosshair" id="view-crosshair" aria-hidden="true"></div>
          <div id="teleport-panel" class="teleport-panel hidden">
            <div class="teleport-card">
              <h3>Teleport</h3>
              <p class="hint">Click the map. North is up. You stay facing the way you were looking.</p>
              <canvas id="teleport-map" width="280" height="280"></canvas>
              <label class="teleport-alt">
                Altitude
                <input id="teleport-alt" type="range" min="2" max="12000" step="10" value="2" />
                <span id="teleport-alt-val">2 m</span>
              </label>
              <p class="hint" id="teleport-where">Center · 2 m</p>
            </div>
          </div>
          <div class="sim-corner" id="sim-corner">
            <div id="field-legend" class="radar-legend hidden">
              <div class="radar-legend-title"></div>
              <div class="radar-legend-bar"></div>
              <div class="radar-legend-ticks"></div>
            </div>
            <div id="swath-legend" class="radar-legend hidden">
              <div class="radar-legend-title">Rain so far, mm</div>
              <div class="radar-legend-bar"></div>
              <div class="radar-legend-ticks"></div>
            </div>
            <div id="radar-legend" class="radar-legend hidden" aria-hidden="true">
              <div class="radar-legend-title">dBZ</div>
              <div class="radar-legend-bar"></div>
              <div class="radar-legend-ticks"><span>5</span><span>30</span><span>50</span><span>70</span></div>
            </div>
          </div>
          <div id="view-note" class="view-note hidden" role="status"></div>
          <div id="keys-help" class="leave-sim-confirm hidden" role="dialog" aria-modal="true" aria-labelledby="keys-title">
            <div class="leave-sim-card keys-card">
              <h3 id="keys-title">Keys</h3>
              <dl>
                <div><dt><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows</dt><dd>Move</dd></div>
                <div><dt><kbd>Shift</kbd></dt><dd>Move faster</dd></div>
                <div><dt>Drag, scroll</dt><dd>Look, zoom</dd></div>
                <div><dt><kbd>Space</kbd></dt><dd>Pause or resume</dd></div>
                <div><dt><kbd>[</kbd><kbd>]</kbd></dt><dd>Slower, faster</dd></div>
                <div><dt><kbd>M</kbd></dt><dd>3D or maps</dd></div>
                <div><dt><kbd>T</kbd></dt><dd>Tools</dd></div>
                <div><dt><kbd>F</kbd></dt><dd>Walk pace</dd></div>
                <div><dt><kbd>N</kbd></dt><dd>Sound</dd></div>
                <div><dt><kbd>C</kbd></dt><dd>Conditions</dd></div>
                <div><dt><kbd>H</kbd></dt><dd>Hide panels</dd></div>
                <div><dt><kbd>P</kbd></dt><dd>Save picture</dd></div>
                <div><dt><kbd>Esc</kbd></dt><dd>Close what is open</dd></div>
              </dl>
              <div class="leave-sim-actions"><button type="button" id="btn-keys-close">Close</button></div>
            </div>
          </div>
          <div id="run-notice" class="run-notice" role="status" hidden>
            <span></span>
            <button type="button" id="btn-run-notice-close" class="icon-btn" aria-label="Close message">×</button>
          </div>
          <div id="leave-sim-confirm" class="leave-sim-confirm hidden" role="dialog" aria-modal="true" aria-labelledby="leave-sim-title">
            <div class="leave-sim-card">
              <h3 id="leave-sim-title">Leave sim?</h3>
              <p>The current run will stop and you will return to setup.</p>
              <div class="leave-sim-actions">
                <button type="button" id="btn-leave-stay">Stay</button>
                <button type="button" id="btn-leave-confirm" class="sim-leave-btn">Leave sim</button>
              </div>
            </div>
          </div>
          <div id="batch-overlay" class="batch-overlay hidden" aria-live="polite">
            <div class="batch-overlay-card">
              <h3>Batch run</h3>
              <p id="batch-status">Preparing…</p>
              <div class="batch-progress-track">
                <div id="batch-progress-bar" class="batch-progress-bar"></div>
              </div>
              <p id="batch-progress-meta" class="hint">—</p>
              <button type="button" id="btn-batch-cancel">Cancel</button>
            </div>
          </div>
          <div id="playback-bar" class="playback-bar hidden">
            <button type="button" id="btn-playback-play">Play</button>
            <input id="playback-scrub" type="range" min="0" max="0" step="1" value="0" />
            <select id="playback-speed" title="Playback speed">
              <option value="0.5">0.5×</option>
              <option value="1" selected>1×</option>
              <option value="2">2×</option>
              <option value="4">4×</option>
              <option value="10">10×</option>
              <option value="30">30×</option>
              <option value="60">60×</option>
            </select>
            <span id="playback-meta" class="playback-meta">frame 0/0</span>
          </div>
        </div>
        <aside id="world-drawer" class="sim-drawer world-drawer hidden" aria-label="Synoptic model">
          <header class="sim-drawer__head">
            <h2>Weather around this run</h2>
            <button type="button" id="btn-world-close" class="icon-btn" aria-label="Close">×</button>
          </header>
          <div class="sim-drawer__body" id="world-host"></div>
        </aside>
        <aside id="sim-menu" class="sim-drawer sim-menu hidden" aria-label="Settings">
          <header class="sim-drawer__head">
            <h2>Settings</h2>
            <button type="button" id="btn-sim-menu-close" class="icon-btn" aria-label="Close settings">×</button>
          </header>
          <div class="sim-drawer__body">
            <div class="sim-menu-actions">
              <button type="button" id="btn-save" title="Save current simulation setup to a .sfz file">Save run</button>
              <label class="file-btn file-btn-load" title="Load a .sfz save file">
                Load run
                <input id="load-file" type="file" accept=".sfz,.json" hidden />
              </label>
            </div>

            <details class="menu-section" open id="menu-section-sun">
              <summary>Sun and season</summary>
              <div class="menu-section-body sun-controls">
                <div id="sun-panel" class="sun-panel">
                  <label>
                    Hour
                    <input id="live-hour" type="range" min="0" max="23.75" step="0.25" value="15" />
                    <span id="live-hour-val">15:00:00</span>
                  </label>
                  <label>
                    Latitude
                    <input id="live-lat" type="range" min="-60" max="60" step="1" value="-34" />
                    <span id="live-lat-val">-34°</span>
                  </label>
                  <label>
                    Month
                    <input id="live-month" type="range" min="1" max="12" step="1" value="11" />
                    <span id="live-month-val">Nov</span>
                  </label>
                  <label title="Storm time a full day and night takes. 24 h is a true day; shorter days give the sun less time to heat the ground.">
                    Day length
                    <input id="live-day" type="range" min="0" max="${DAY_LENGTHS.length - 1}" step="1" value="${dayLengthIndex(DEFAULT_DAY_LENGTH)}" />
                    <span id="live-day-val">${DEFAULT_DAY_LENGTH} h</span>
                  </label>
                  <label class="pause-time-label">
                    <input id="live-pause" type="checkbox" />
                    Pause clock / sun
                  </label>
                </div>
              </div>
            </details>

            <details class="menu-section" open id="menu-section-look">
              <summary>Clouds and light</summary>
              <div class="menu-section-body">
                <label class="sim-speed">
                  Cloud look
                  <select id="cloud-look" title="Sun and erosion matched to a reference photo.">
                    <option value="">Live sun</option>
                    <option value="E_afternoonHighDeck">3pm AEST high deck</option>
                    <option value="A_towerWithAnvil">Tower with anvil</option>
                    <option value="B_matureAnvil">Mature anvil</option>
                    <option value="C_flatBaseRain">Flat base and rain</option>
                    <option value="D_towerPileus">Tower with pileus</option>
                  </select>
                </label>
                <div class="cloud-tune">
                  <label>
                    Core density
                    <input id="cloud-gain" type="range" min="0.25" max="2.5" step="0.05" value="1" />
                    <span id="cloud-gain-val">1.00</span>
                  </label>
                  <label>
                    Base darkness
                    <input id="cloud-sigma" type="range" min="0.0005" max="0.014" step="0.0001" value="0.011" />
                    <span id="cloud-sigma-val">0.0110</span>
                  </label>
                  <label>
                    Cloud distance
                    <input id="cloud-distance" type="range" min="8000" max="80000" step="1000" value="28000" />
                    <span id="cloud-distance-val">28 km</span>
                  </label>
                  <label>
                    Liquid billow
                    <input id="cloud-erosion" type="range" min="0" max="1" step="0.05" value="1" />
                    <span id="cloud-erosion-val">1.00</span>
                  </label>
                  <label>
                    Ice fibres
                    <input id="cloud-erosion-ice" type="range" min="0" max="1" step="0.05" value="0.5" />
                    <span id="cloud-erosion-ice-val">0.50</span>
                  </label>
                  <label>
                    Rain shaft thickness
                    <input id="cloud-sigma-rain" type="range" min="0.0002" max="0.008" step="0.0001" value="0.0022" />
                    <span id="cloud-sigma-rain-val">0.0022</span>
                  </label>
                  <label>
                    Lightning frequency
                    <input id="lightning-freq" type="range" min="0" max="1" step="0.01" value="1" />
                    <span id="lightning-freq-val">100%</span>
                  </label>
                  <label title="Severe-weather green cast on sky, ambient, and shafts">
                    Green hue
                    <input id="cloud-green-hue" type="range" min="0" max="1" step="0.01" value="0" />
                    <span id="cloud-green-hue-val">0%</span>
                  </label>
                </div>
              </div>
            </details>

            <details class="menu-section" id="menu-section-strike">
              <summary>Test lightning</summary>
              <div class="menu-section-body">
                <label class="sim-speed">
                  Type
                  <select id="strike-kind" title="Kind of flash to fire at the storm">
                    <option value="random">Random</option>
                    <option value="negcg">Cloud-to-ground (negative)</option>
                    <option value="poscg">Cloud-to-ground (positive)</option>
                    <option value="ribbon">Ribbon (wind-blown strokes)</option>
                    <option value="bead">Bead lightning</option>
                    <option value="anvil">Anvil crawler to ground</option>
                    <option value="ic">Intra-cloud</option>
                    <option value="ca">Cloud-to-air</option>
                    <option value="spider">Spider crawler</option>
                    <option value="chain">Crawler chain</option>
                    <option value="sprite">Sprite</option>
                  </select>
                </label>
                <label class="pause-time-label" title="Pick a random strength for each flash">
                  <input id="strike-auto" type="checkbox" checked />
                  Auto strength
                </label>
                <div class="cloud-tune">
                  <label title="Strength sets the colour, thickness and brightness of the flash">
                    Strength
                    <input id="strike-strength" type="range" min="0" max="1" step="0.01" value="0.6" disabled />
                    <span id="strike-strength-val">60%</span>
                  </label>
                </div>
                <button type="button" id="btn-strike" title="Fire a flash at the heaviest rain, or ahead of you when it is dry">⚡ Strike now</button>
              </div>
            </details>

            <details class="menu-section" id="menu-section-tornado">
              <summary>Tornadoes</summary>
              <div class="menu-section-body">
                <ol id="tornado-log" class="tornado-log"><li class="tornado-log__none">None so far.</li></ol>
                <label class="sim-speed">
                  Strength
                  <select id="tornado-strength" title="Class on the enhanced Fujita scale">
                    <option value="33">EF0 · 33 m/s</option>
                    <option value="44">EF1 · 44 m/s</option>
                    <option value="55" selected>EF2 · 55 m/s</option>
                    <option value="67">EF3 · 67 m/s</option>
                    <option value="82">EF4 · 82 m/s</option>
                    <option value="95">EF5 · 95 m/s</option>
                  </select>
                </label>
                <label class="sim-speed">
                  Direction
                  <select id="tornado-spin" title="Seen from above">
                    <option value="" selected>As the storm turns</option>
                    <option value="1">Anticlockwise</option>
                    <option value="-1">Clockwise</option>
                  </select>
                </label>
                <button type="button" id="btn-make-tornado" title="Drop a tornado under the strongest updraft for about 15 minutes of storm time. It needs a cloud to hang from">Make a tornado</button>
              </div>
            </details>

            <div id="advanced-settings-host"></div>

            <details class="menu-section">
              <summary>Run details</summary>
              <div class="menu-section-body">
                <span class="solver-badge" id="solver-badge" title="Live physics backend">CPU</span>
                <p class="stats" id="sim-stats">—</p>
              </div>
            </details>
          </div>
        </aside>
        <aside class="sim-drawer sounding-drawer hidden" id="sounding-drawer">
          <div class="sim-drawer__head">
            <h2 id="panel-title">Sounding &amp; fronts</h2>
            <button type="button" id="btn-hide-panel" class="icon-btn" aria-label="Close sounding" title="Close">×</button>
          </div>
          <div class="sim-drawer__body sounding-drawer-body">
            <p class="panel-desc" id="panel-desc">Edit the sounding, choose which edges receive it, then apply. The running storm stays in place.</p>
            ${soundingFeedMarkup("snd")}
            <div id="creator-host"></div>
            <div class="sounding-drawer-actions panel-actions">
              <button type="button" id="btn-apply" class="primary">Apply to edges</button>
              <button type="button" id="btn-export">Export</button>
              <button type="button" id="btn-default">Default</button>
            </div>
            <div id="fronts-panel" class="fronts-panel fronts-below-sounding">
              <div id="fronts-editor-host"></div>
              <div class="fronts-apply-row">
                <button type="button" id="btn-apply-fronts" class="primary">Apply fronts</button>
                <span class="hint" id="fronts-status">Applies to the running simulation</span>
              </div>
            </div>
          </div>
        </aside>
      </div>
    `;
    this.host.appendChild(this.simScreen);
    this.warmUp();
    paintLegend(
      this.simScreen.querySelector("#radar-legend .radar-legend-bar") as HTMLElement,
      this.simScreen.querySelector("#radar-legend .radar-legend-ticks") as HTMLElement,
      MAP_PRODUCTS.refl,
    );
    this.simScreen.querySelector("#sim-corner")!.append(this.conditions.root);
    this.paintSwathLegend();

    this.viewport = this.simScreen.querySelector("#viewport") as HTMLElement;
    this.statsEl = this.simScreen.querySelector("#sim-stats") as HTMLElement;
    this.panelTitle = this.simScreen.querySelector("#panel-title") as HTMLElement;
    this.panelDesc = this.simScreen.querySelector("#panel-desc") as HTMLElement;

    this.bindSimUi();
  }

  private syncSoundingFromEditors(): SoundingLevel[] {
    if (this.creator) return this.creator.getLevels();
    return this.sounding;
  }

  private refreshSoundingFeedStatus(applied?: DomainEdge[]): void {
    const wrapped = this.sessionMode === "live" && !!this.solver?.grid.wrap;
    const state = this.soundingFeed?.getState() ?? defaultSoundingFeed();
    const applyBtn = this.simScreen.querySelector(
      "#btn-apply",
    ) as HTMLButtonElement | null;
    if (applyBtn && this.sessionMode === "live") {
      applyBtn.disabled = wrapped || state.edges.length === 0;
    }
    if (wrapped) {
      this.soundingFeed?.setStatus(
        "The edges of this run wrap around, so no outside air comes in and soundings do not feed them.",
      );
      return;
    }
    if (state.synopticModel) {
      this.soundingFeed?.setStatus(
        "The edges follow the drawn fronts, highs and lows. Apply still sets the background sounding they build on.",
      );
      return;
    }
    if (applied?.length) {
      this.soundingFeed?.setStatus(
        `The air coming in at ${edgeListLabel(applied)} now changes over to this sounding. It comes in gradually, at some places sooner than at others, and the storms already there carry on.`,
      );
      return;
    }
    this.soundingFeed?.setStatus(
      `Apply changes the air coming in at ${edgeListLabel(state.edges)}, gradually. The run keeps going.`,
    );
  }

  private onSoundingFeedChange(edges: DomainEdge[], synopticModel: boolean): void {
    this.boundaries.synopticModel = synopticModel;
    if (this.sessionMode === "live" && this.solver) {
      this.solver.setBoundarySoundings(this.boundaries);
      this.live?.boundaries(this.boundaries);
    }
    if (edges.length === 1 && this.creator) {
      const edge = edges[0];
      // Reload only when the edited edge changes. Reselecting the same edge
      // must keep the sounding the user is about to apply again.
      if (edge !== this.loadedBoundaryEdge) {
        this.creator.setLevels(this.boundaries[edge]);
        this.loadedBoundaryEdge = edge;
      }
    } else {
      this.loadedBoundaryEdge = null;
    }
    this.refreshSoundingFeedStatus();
  }

  /** Write the editor sounding onto the selected edges. Does not reset the run. */
  private applyEdgeSoundings(): void {
    if (this.sessionMode !== "live" || !this.solver) return;
    const state = this.soundingFeed?.getState() ?? defaultSoundingFeed();
    if (!state.edges.length) {
      this.refreshSoundingFeedStatus();
      return;
    }
    const levels = this.syncSoundingFromEditors().map((l) => ({ ...l }));
    for (const edge of state.edges) {
      this.boundaries[edge] = levels.map((l) => ({ ...l }));
    }
    this.boundaries.synopticModel = state.synopticModel;
    this.solver.setBoundarySoundings(this.boundaries);
    this.live?.boundaries(this.boundaries);
    this.loadedBoundaryEdge = state.edges.length === 1 ? state.edges[0] : null;
    this.refreshSoundingFeedStatus(state.edges);
  }

  private openSoundingDrawer(): void {
    this.setSettingsOpen(false);
    this.setWorldOpen(false);
    this.setDrawer("#sounding-drawer", "#btn-open-sounding", true);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.creator?.resize();
        this.frontEditor?.resize();
      });
    });
  }

  private closeSoundingDrawer(): void {
    this.setDrawer("#sounding-drawer", "#btn-open-sounding", false);
  }

  private setSettingsOpen(open: boolean): void {
    if (open) {
      this.closeSoundingDrawer();
      this.setWorldOpen(false);
    }
    this.setDrawer("#sim-menu", "#btn-sim-menu", open);
  }

  private setWorldOpen(open: boolean): void {
    if (open) {
      this.closeSoundingDrawer();
      this.setSettingsOpen(false);
    }
    this.setDrawer("#world-drawer", "#btn-world", open);
    this.worldPanel?.show(open);
  }

  /** Where the area lies now. It moves over the ground when it follows its storm. */
  private worldArea(east = 0, north = 0): Area {
    const { lon, lat } = this.worldPlace;
    const grid = this.solver!.grid;
    const perDeg = 111_195;
    return {
      lon: wrapLon(lon + east / (perDeg * Math.cos((lat * Math.PI) / 180))),
      lat: clampLat(lat + north / perDeg, lat < 0),
      xExtent: grid.xExtent,
      yExtent: grid.yExtent,
    };
  }

  /** Weather time to have in hand, so that the storm never waits for the model, s. */
  private worldLead(): number {
    // Storm time. At a short day this is several hours of weather, so no more is taken than is needed.
    return Math.max(600, 5 * this.simSpeed);
  }

  /** Switch the synoptic model on or off while the run goes on. */
  private async setWorld(on: boolean): Promise<void> {
    if (!this.solver || this.sessionMode !== "live") return;
    const ask = ++this.worldAsk;
    this.worldPanel?.setOn(on);
    if (!on) {
      this.leaveWorld();
      return;
    }
    if (!(await this.model.whenReady()) || ask !== this.worldAsk || !this.solver) return;
    const { frameEast = 0, frameNorth = 0 } = this.live?.state ?? {};
    // The place on the panel is where the area is now, wherever the run began.
    const now = this.worldPanel!.place;
    this.worldPlace = {
      lon: wrapLon(now.lon - frameEast / (111_195 * Math.cos((now.lat * Math.PI) / 180))),
      lat: now.lat - frameNorth / 111_195,
    };
    try {
      const { grid, time } = this.solver;
      const frame = await this.model.follow(this.worldArea(frameEast, frameNorth), grid.lv, this.stormSun());
      if (ask !== this.worldAsk || !this.solver) return;
      this.worldOn = true;
      this.worldReach = time;
      this.sendWorldFrames();
      this.live?.largeScale(frame, true);
      this.live?.synoptic(this.runSynoptic());
      this.pushFrontsToMap();
    } catch (err) {
      console.warn("The synoptic model did not start:", err);
    }
  }

  /** The clock of the storm, for the sun over the weather around it. */
  private stormSun(): StormSun {
    const { time, radiation } = this.solver!;
    return { time, hour: radiation.solarHour, rate: this.clockPaused ? 0 : radiation.diurnalSpeed, month: radiation.month };
  }

  private sendWorldFrames(): void {
    this.model.onFrame = (frame) => this.live?.largeScale(frame);
    if (this.live) {
      this.live.onAreaRain = (rain) => {
        const { frameEast = 0, frameNorth = 0 } = this.live?.state ?? {};
        if (this.worldOn) this.model.stormRain(this.worldArea(frameEast, frameNorth), rain);
      };
    }
  }

  /** Let the run go on without the synoptic model. */
  private leaveWorld(): void {
    this.model.release();
    if (!this.worldOn) return;
    this.worldOn = false;
    this.frontsHeld = true;
    this.live?.largeScale(null);
  }

  /**
   * Weather for a run that starts inside the synoptic model: waits until it is there.
   * Gives null for a run without it, and "stop" when the user changed their mind.
   */
  private async prepareWorld(
    values: SetupValues, world: SavedWorld, loaded: boolean,
  ): Promise<{ frame: LargeScaleFrame; sounding: SoundingLevel[] | null } | null | "stop"> {
    const { model } = this;
    if (loaded) model.begin({ seed: world.seed, south: world.lat < 0, month: values.month, hours: world.hours, calm: world.calm === true, script: world.script ?? [], km: world.km ?? DEFAULT_KM, domain: world.domain ?? "", at: { lon: world.lon, lat: world.lat, xExtent: (values.extentXKm ?? 64) * 1000, yExtent: (values.extentYKm ?? 64) * 1000 }, suns: world.suns ?? [], from: world.from ?? 0 });
    const ask = this.worldAsk;
    let answer: "go" | "without" | "stop" = "go";
    if (!model.ready && !model.failed) {
      const wait = document.createElement("div");
      wait.className = "batch-overlay world-overlay";
      wait.innerHTML = `
        <div class="batch-overlay-card" role="dialog" aria-modal="true" aria-label="Preparing the weather">
          <h3>Preparing the weather</h3>
          <p>Highs, lows and fronts are growing around your area. The run starts by itself.</p>
          <div class="world__track"><div></div></div>
          <div class="leave-sim-actions">
            <button type="button" data-answer="stop">Cancel</button>
            <button type="button" data-answer="without">Start without it</button>
          </div>
        </div>`;
      const bar = wait.querySelector(".world__track > div") as HTMLElement;
      const stop = model.listen(() => (bar.style.width = `${(model.progress * 100).toFixed(1)}%`));
      this.host.append(wait);
      const pressed = new Promise<"without" | "stop">((done) => {
        wait.addEventListener("click", (e) => {
          const a = (e.target as HTMLElement).dataset.answer;
          if (a === "without" || a === "stop") done(a);
        });
      });
      answer = await Promise.race([pressed, model.whenReady().then(() => "go" as const)]);
      stop();
      wait.remove();
    }
    if (answer === "stop" || ask !== this.worldAsk) return "stop";
    if (answer === "without" || !model.ready) return null;
    try {
      const area: Area = {
        lon: world.lon, lat: world.lat,
        xExtent: (values.extentXKm ?? 64) * 1000, yExtent: (values.extentYKm ?? 64) * 1000,
      };
      model.play(false);
      const frame = await model.follow(area, runGrid(values).lv, {
        time: 0, hour: values.startHour, month: values.month,
        rate: this.clockPaused ? 0 : diurnalSpeedFor(DAY_LENGTHS[dayLengthIndex(values.dayLengthH)]),
      });
      return { frame, sounding: world.air ? await model.sounding(area.lon, area.lat, values.zTop) : null };
    } catch (err) {
      console.warn("The run starts without the synoptic model:", err);
      return null;
    }
  }

  /** Drawers sit beside the view, so the view is resized with them. */
  private setDrawer(panel: string, button: string, open: boolean): void {
    const el = this.simScreen.querySelector(panel) as HTMLElement;
    const btn = this.simScreen.querySelector(button) as HTMLElement;
    const was = !el.classList.contains("hidden");
    el.classList.toggle("hidden", !open);
    btn.classList.toggle("active", open);
    btn.setAttribute("aria-expanded", String(open));
    if (was !== open) this.renderer?.resize();
  }

  private isDrawerOpen(panel: string): boolean {
    return !this.simScreen.querySelector(panel)?.classList.contains("hidden");
  }

  /** Makes the buttons, the 3D view and the maps agree about which layers are on. */
  private syncLayers(): void {
    const chip = (id: string, on: boolean) => {
      const btn = this.simScreen.querySelector(id);
      btn?.classList.toggle("active", on);
      btn?.setAttribute("aria-pressed", String(on));
    };
    chip("#btn-clouds", this.showClouds);
    chip("#btn-droplets", this.showDroplets);
    chip("#btn-swath", this.showSwath);
    chip("#btn-coldpool", this.showColdPool);
    chip("#btn-tornadoes", getToggles().enableTornadoes);
    chip("#btn-follow-storm", this.followStorm);
    chip("#btn-single-cell", this.singleCell);
    chip("#btn-walk", this.walkPace);
    chip("#btn-sound", this.soundOn);
    chip("#btn-speaker-safe", this.speakerSafe);
    chip("#btn-radar3d", this.showRadar3d);
    chip("#btn-winds", this.showSurfaceWinds);
    chip("#btn-conditions", this.conditions.on);
    this.syncDamage();
    this.syncViewSwitch();
    (this.simScreen.querySelector("#sel-field") as HTMLSelectElement).value = this.fieldMode;

    // The maps cover the 3D view and have a legend and wind arrows of their own.
    const view3d = !this.showRadar2d;
    const show = (id: string, on: boolean) => {
      const el = this.simScreen.querySelector(id);
      el?.classList.toggle("hidden", !on);
      el?.setAttribute("aria-hidden", String(!on));
    };
    const live = this.sessionMode === "live";
    show("#radar-legend", view3d && this.showRadar3d);
    show("#swath-legend", view3d && live && this.showSwath);
    show("#field-legend", view3d && live && this.fieldMode !== "off");
    this.paintFieldLegend();
    // Recordings hold no temperatures or winds.
    this.conditions.root.classList.toggle("hidden", !view3d || !live || !this.conditions.on);

    this.radar2d?.setVisible(!view3d);
    this.radar2d?.setWindsVisible(this.showSurfaceWinds && !view3d);
    const r = this.renderer;
    if (!r) return;
    r.setVolumeVisible(this.showClouds);
    r.setRadarVisible(this.showRadar3d);
    r.setWindsVisible(this.showSurfaceWinds && view3d);
    r.setDropletsVisible(this.showDroplets && view3d);
    r.setShowSwath(this.showSwath && view3d && live);
    r.setShowColdPool(this.showColdPool && view3d && live);
    r.setShowTornadoes(getToggles().enableTornadoes);
    r.setShowFronts(this.showFronts3d && view3d);
    r.setFieldMode(view3d && live ? this.fieldMode : "off");
  }

  private paintFieldLegend(): void {
    if (this.fieldMode === "off") return;
    const box = this.simScreen.querySelector("#field-legend")!;
    const info = FIELD_INFO[this.fieldMode];
    box.querySelector(".radar-legend-title")!.textContent = `${info.title}, ${info.units}`;
    (box.querySelector(".radar-legend-bar") as HTMLElement).style.background = `linear-gradient(90deg, ${info.stops.join(", ")})`;
    const ticks = [info.min, (info.min + info.max) / 2, info.max];
    box.querySelector(".radar-legend-ticks")!.innerHTML = ticks.map((t) => `<span>${t}</span>`).join("");
  }

  private paintSwathLegend(): void {
    const box = this.simScreen.querySelector("#swath-legend")!;
    const n = SWATH_COLORS.length;
    const bands = SWATH_COLORS.map(([, c], k) => `rgb(${c.join(",")}) ${(k * 100) / n}% ${((k + 1) * 100) / n}%`);
    (box.querySelector(".radar-legend-bar") as HTMLElement).style.background = `linear-gradient(90deg, ${bands.join(", ")})`;
    const from = [0.5, ...SWATH_COLORS.slice(0, -1).map(([mm]) => mm)];
    const ticks = box.querySelector(".radar-legend-ticks") as HTMLElement;
    ticks.classList.add("radar-legend-ticks--bands");
    ticks.innerHTML = from.map((mm) => `<span>${mm}</span>`).join("");
  }

  /** A line at the top of the view that goes away by itself. */
  private note(text: string): void {
    const el = this.simScreen.querySelector("#view-note") as HTMLElement;
    el.textContent = text;
    el.classList.remove("hidden");
    window.clearTimeout(this.noteTimer);
    this.noteTimer = window.setTimeout(() => el.classList.add("hidden"), 2500);
  }

  private setPanelsHidden(hidden: boolean): void {
    if (this.viewport.classList.contains("bare") === hidden || (hidden && this.showRadar2d)) return;
    this.viewport.classList.toggle("bare", hidden);
    if (hidden) this.note("Panels hidden. Press H to bring them back.");
  }

  private setKeysHelp(open: boolean): void {
    this.simScreen.querySelector("#keys-help")!.classList.toggle("hidden", !open);
  }

  /** Go one step up or down the list of speeds. */
  private changeSpeed(by: 1 | -1): void {
    if (this.sessionMode !== "live") return;
    const n = SIM_SPEEDS.indexOf(this.simSpeed) + by;
    if (n < 0 || n >= SIM_SPEEDS.length) return;
    const el = this.simScreen.querySelector("#sim-speed") as HTMLSelectElement;
    el.value = String(SIM_SPEEDS[n]);
    el.dispatchEvent(new Event("change"));
    this.note(`Speed: ${el.selectedOptions[0].textContent}`);
  }

  private async savePicture(): Promise<void> {
    if (!this.renderer || this.showRadar2d) return;
    const picture = await this.renderer.picture();
    if (!picture) return;
    const clock = this.solver?.getSolarStatus().clock.replace(/:/g, "-") ?? "";
    saveFile(picture, `${this.runName} ${clock}`, "png");
    this.note("Picture saved to your downloads.");
  }

  /** The 3D / Maps switch shows which of the two is on screen. */
  private syncViewSwitch(): void {
    const set = (id: string, on: boolean) => {
      const btn = this.simScreen.querySelector(id);
      btn?.classList.toggle("active", on);
      btn?.setAttribute("aria-pressed", String(on));
    };
    set("#btn-view3d", !this.showRadar2d);
    set("#btn-radar2d", this.showRadar2d);
  }

  private setPaused(paused: boolean): void {
    this.paused = paused;
    this.heldLayers = "";
    this.live?.lightning(paused);
    if (!paused) this.lightningWall = 0;
    this.syncPauseButton();
  }

  /**
   * Push a new synoptic pattern into the running simulation. The difference to the
   * old one goes onto the air right away, so there is no need for a restart.
   */
  private applyFronts(setup: SynopticSetup): void {
    this.lastEditorSetup = cloneSynoptic(setup);
    if (!this.worldOn) this.frontsHeld = false;
    const merged = this.mergeSimPositions(setup);
    this.synoptic = merged;
    this.solver?.setSynoptic(this.runSynoptic());
    this.live?.synoptic(this.runSynoptic());
    this.pushFrontsToMap();
    const status = this.simScreen.querySelector("#fronts-status") as HTMLElement | null;
    if (status) {
      const fronts = merged.fronts.filter((f) => f.enabled).length;
      status.textContent = this.solver?.grid.wrap
        ? "The edges of this run wrap around, so fronts, highs and lows are left out."
        : this.worldOn
          ? "The synoptic model is on, so drawn fronts are left out."
        : `Applied · ${fronts} front${fronts === 1 ? "" : "s"} active`;
    }
  }

  /**
   * The pattern the simulation runs with. A front or low cannot meet itself across
   * joined edges, so a wrapped run leaves the pattern out. Saves still keep it.
   */
  private runSynoptic(): SynopticSetup {
    return this.frontsOut() ? { ...this.synoptic, enabled: false } : this.synoptic;
  }

  private frontsOut(): boolean {
    return !!this.solver?.grid.wrap || this.worldOn || this.frontsHeld;
  }

  /**
   * Fronts travel with the air while the simulation runs, so the pattern the editor
   * holds is behind the one on the map. A front the user has not touched
   * keeps the position it has in the simulation, so applying the pattern
   * does not snap it back to where it was drawn.
   */
  private mergeSimPositions(setup: SynopticSetup): SynopticSetup {
    const out = cloneSynoptic(setup);
    if (!this.simFronts.length) return out;
    for (const front of out.fronts) {
      const sim = this.simFronts.find((f) => f.id === front.id);
      if (!sim) continue;
      const prev = this.lastEditorSetup?.fronts.find((f) => f.id === front.id);
      const untouched = !prev || samePoints(prev.points, front.points);
      if (!untouched) continue;
      // With its strength: a front that the run has weakened stays weak.
      Object.assign(front, sim, { enabled: front.enabled });
    }
    return out;
  }

  /** Apply the edited pattern a moment after the user stops changing it. */
  private scheduleFrontsApply(setup: SynopticSetup): void {
    const status = this.simScreen.querySelector("#fronts-status") as HTMLElement | null;
    if (status) status.textContent = "Pending…";
    if (this.frontsApplyTimer) window.clearTimeout(this.frontsApplyTimer);
    this.frontsApplyTimer = window.setTimeout(() => {
      this.frontsApplyTimer = 0;
      this.applyFronts(setup);
    }, 500);
  }

  /** Draw the active fronts on the 2D map so they are visible while running. */
  private pushFrontsToMap(): void {
    this.radar2d?.setFronts(this.frontsOut() ? [] : this.synoptic.fronts);
  }

  private syncPauseButton(): void {
    const btn = this.simScreen.querySelector(
      "#btn-pause",
    ) as HTMLButtonElement | null;
    if (!btn) return;
    if (this.sessionMode === "playback") {
      btn.disabled = false;
      btn.textContent = this.playbackPlaying ? "Pause" : "Resume";
      btn.classList.toggle("active", !this.playbackPlaying);
      btn.title = "Pause / resume playback (Space)";
    } else if (this.sessionMode === "batching") {
      btn.textContent = "Pause";
      btn.classList.remove("active");
      btn.disabled = true;
      btn.title = "Batch integrating…";
    } else {
      btn.disabled = false;
      btn.textContent = this.paused ? "Resume" : "Pause";
      btn.classList.toggle("active", this.paused);
      btn.title = "Pause / resume simulation time (Space)";
    }
  }

  private setPlaybackPlaying(playing: boolean): void {
    this.playbackPlaying = playing;
    this.paused = !playing;
    const playBtn = this.simScreen.querySelector(
      "#btn-playback-play",
    ) as HTMLButtonElement | null;
    if (playBtn) {
      playBtn.textContent = playing ? "Pause" : "Play";
      playBtn.classList.toggle("active", playing);
    }
    this.syncPauseButton();
  }

  private syncSessionControls(): void {
    const review = this.sessionMode === "playback";
    const batching = this.sessionMode === "batching";
    const lockPhysics = review || batching;
    this.soundingFeed?.setDisabled(lockPhysics);
    this.worldPanel?.setLocked(lockPhysics);
    for (const id of [
      "#btn-tools",
      "#btn-reset",
      "#btn-apply",
      "#btn-default",
    ]) {
      const el = this.simScreen.querySelector(id) as HTMLButtonElement | null;
      if (el) el.disabled = lockPhysics;
    }
    const sunPanel = this.simScreen.querySelector(
      "#sun-panel",
    ) as HTMLElement | null;
    if (lockPhysics) this.setToolsOpen(false);
    if (sunPanel) {
      for (const input of sunPanel.querySelectorAll("input")) {
        (input as HTMLInputElement).disabled = lockPhysics;
      }
    }
    this.radar2d?.setRecordedOnly(review);
    if (!lockPhysics) this.refreshSoundingFeedStatus();
    // Winds need live fields — not stored in batch frames
    if (review && this.showSurfaceWinds) {
      this.showSurfaceWinds = false;
      this.renderer?.setWindsVisible(false);
      this.radar2d?.setWindsVisible(false);
      this.simScreen
        .querySelector("#btn-winds")
        ?.classList.remove("active");
    }
    const windsBtn = this.simScreen.querySelector(
      "#btn-winds",
    ) as HTMLButtonElement | null;
    if (windsBtn) {
      windsBtn.disabled = review;
      windsBtn.title = review
        ? "Surface winds not recorded in batch review"
        : "Surface wind direction arrows (overlay on 3D or Maps 2D)";
    }
    this.viewport.classList.toggle("playback-mode", review);
    this.simScreen
      .querySelector("#playback-bar")
      ?.classList.toggle("hidden", !review);
    this.simScreen
      .querySelector("#batch-overlay")
      ?.classList.toggle("hidden", !batching);
    const hint = this.simScreen.querySelector("#look-hint") as HTMLElement | null;
    if (hint) {
      if (review) {
        hint.textContent = "Scrub the timeline below";
      } else if (batching) {
        hint.textContent = "Integrating batch run…";
      } else {
        hint.textContent = "Drag to look · WASD to move · ? for keys";
      }
    }
    this.syncPauseButton();
  }

  private setClockPaused(paused: boolean): void {
    this.clockPaused = paused;
    if (this.solver) this.solver.clockPaused = paused;
    this.live?.clock(paused);
    const chk = this.simScreen.querySelector(
      "#live-pause",
    ) as HTMLInputElement | null;
    if (chk) chk.checked = paused;
  }

  private bindSimUi(): void {
    const q = (id: string) => this.simScreen.querySelector(id) as HTMLElement;

    q("#btn-hide-panel").addEventListener("click", () => {
      this.closeSoundingDrawer();
    });
    q("#btn-open-sounding").addEventListener("click", () => {
      if (this.isDrawerOpen("#sounding-drawer")) this.closeSoundingDrawer();
      else this.openSoundingDrawer();
    });
    q("#btn-world").addEventListener("click", () => this.setWorldOpen(!this.isDrawerOpen("#world-drawer")));
    q("#btn-world-close").addEventListener("click", () => this.setWorldOpen(false));
    q("#btn-pause").addEventListener("click", () => {
      if (this.sessionMode === "batching") return;
      if (this.sessionMode === "playback") {
        this.setPlaybackPlaying(!this.playbackPlaying);
      } else {
        this.setPaused(!this.paused);
      }
    });

    q("#live-pause").addEventListener("change", () => {
      if (this.sessionMode !== "live") return;
      this.setClockPaused((q("#live-pause") as HTMLInputElement).checked);
    });

    this.tools = new StirPanel(
      q("#viewport"),
      () => this.toolScene(),
      (use) => this.useTool(use),
      () => this.radar2d?.setBubbleRadius(this.tools?.radiusM() ?? 0),
      () => this.setToolsOpen(false),
    );
    const toggleTools = () => {
      if (this.sessionMode === "live" && this.solver) this.setToolsOpen(!this.tools.open);
    };
    q("#btn-tools").addEventListener("click", toggleTools);

    q("#btn-reset").addEventListener("click", async () => {
      if (this.sessionMode !== "live" || !this.solver) return;
      let largeScale: LargeScaleFrame | null = null;
      if (this.worldOn) {
        const { grid } = this.solver;
        const ask = this.worldAsk;
        // Back to the weather this run began with.
        largeScale = await this.model.follow(this.worldArea(), grid.lv, { ...this.stormSun(), time: 0 }, true).catch(() => null);
        if (ask !== this.worldAsk || !this.solver) return;
        this.worldReach = 0;
      }
      const levels = this.syncSoundingFromEditors();
      this.sounding = levels.map((l) => ({ ...l }));
      this.boundaries = defaultBoundarySoundings(this.sounding);
      this.boundaries.synopticModel =
        this.soundingFeed?.getState().synopticModel ?? false;
      const opts = {
        bubbleStrength: this.bubbleStrength,
        bubbleRadiusFrac: BUBBLE_RADIUS_FRAC * (this.pendingSetup?.bubbleWidth ?? 1),
        bubbleAt: this.pendingSetup?.bubbleAt,
        synoptic: this.runSynoptic(),
        // Without it a new sounding would flatten the painted land.
        surface: this.surfaceOf(this.pendingSetup),
        boundaries: this.boundaries,
        largeScale,
      };
      this.solver.reset(levels, opts);
      this.live?.reset(levels, opts);
      // Warmer or drier air changes what grows on the painted land.
      this.syncLand();
      this.radar2d?.restart();
      // While paused nothing else would fetch the new start.
      this.heldStale = true;
      this.refreshSoundingFeedStatus();
      if (this.followStorm) {
        this.solver.setFollowStorm(true);
        this.live?.followStorm(true);
      }
    });

    q("#btn-run-notice-close").addEventListener("click", () => {
      this.runNoticeClosed = q("#run-notice span").textContent ?? "";
      q("#run-notice").hidden = true;
    });
    q("#btn-batch-cancel").addEventListener("click", () => {
      if (this.batchFailed) {
        this.returnToMenu();
        return;
      }
      this.batchCancel = true;
      this.live?.cancelBatch();
    });

    q("#btn-playback-play").addEventListener("click", () => {
      if (this.sessionMode !== "playback") return;
      this.setPlaybackPlaying(!this.playbackPlaying);
    });

    const scrub = q("#playback-scrub") as HTMLInputElement;
    scrub.addEventListener("input", () => {
      if (this.sessionMode !== "playback") return;
      this.playbackIndex = Number(scrub.value);
      this.playbackAccumMs = 0;
      this.showPlaybackFrame(this.playbackIndex);
    });

    const speedSel = q("#playback-speed") as HTMLSelectElement;
    speedSel.addEventListener("change", () => {
      this.playbackSpeed = Number(speedSel.value) || 1;
    });

    q("#btn-menu").addEventListener("click", () => {
      this.setLeaveConfirm(true);
    });
    q("#btn-leave-stay").addEventListener("click", () => {
      this.setLeaveConfirm(false);
    });
    q("#btn-leave-confirm").addEventListener("click", () => {
      this.setLeaveConfirm(false);
      this.leaveSim();
    });
    q("#leave-sim-confirm").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this.setLeaveConfirm(false);
    });

    q("#btn-clouds").addEventListener("click", () => {
      this.showClouds = !this.showClouds;
      this.syncLayers();
      if (this.sessionMode === "playback") {
        this.showPlaybackFrame(this.playbackIndex);
      }
    });

    q("#btn-radar3d").addEventListener("click", () => {
      this.showRadar3d = !this.showRadar3d;
      if (this.showRadar3d) this.mapBucket = -1;
      this.syncLayers();
      if (this.sessionMode === "playback") {
        this.showPlaybackFrame(this.playbackIndex);
      }
    });

    q("#btn-radar2d").addEventListener("click", () => {
      this.showRadar2d = !this.showRadar2d;
      this.syncLayers();
      if (this.showRadar2d && this.tools.open) this.radar2d?.setPlacing(true);
      if (this.sessionMode === "playback") {
        this.showPlaybackFrame(this.playbackIndex);
      }
    });

    q("#btn-view3d").addEventListener("click", () => this.closeMaps2d());

    q("#btn-winds").addEventListener("click", () => {
      if (this.sessionMode === "playback" || this.sessionMode === "batching") {
        return;
      }
      this.showSurfaceWinds = !this.showSurfaceWinds;
      this.liveWindsAsk = 0;
      this.liveWindStride = -1;
      this.syncLayers();
    });

    q("#btn-droplets").addEventListener("click", () => {
      this.showDroplets = !this.showDroplets;
      this.syncLayers();
      if (this.sessionMode === "playback") {
        this.showPlaybackFrame(this.playbackIndex);
      }
    });

    q("#btn-swath").addEventListener("click", () => {
      this.showSwath = !this.showSwath;
      this.syncLayers();
    });
    q("#btn-coldpool").addEventListener("click", () => {
      this.showColdPool = !this.showColdPool;
      this.syncLayers();
    });
    q("#btn-tornadoes").addEventListener("click", () => {
      setToggles({ enableTornadoes: !getToggles().enableTornadoes });
      this.advancedSync?.syncFromStore();
      this.applyAdvancedSettings();
    });
    q("#btn-damage").addEventListener("click", () => {
      this.showDamage = !this.showDamage;
      this.damageChosen = true;
      this.syncLayers();
    });
    q("#btn-to-tornado").addEventListener("click", () => {
      if (this.renderer?.goToTornado()) this.refreshPlayerHud();
    });
    q("#btn-make-tornado").addEventListener("click", () => {
      if (this.live) this.live.onTornadoRefused = () => (this.tornadoRefusedUntil = performance.now() + 8000);
      const spin = Number((q("#tornado-spin") as HTMLSelectElement).value);
      this.live?.tornado(
        Number((q("#tornado-strength") as HTMLSelectElement).value),
        spin === 0 ? undefined : spin > 0 ? 1 : -1,
      );
    });
    q("#btn-follow-storm")?.addEventListener("click", () => {
      this.followStorm = !this.followStorm;
      this.solver?.setFollowStorm(this.followStorm);
      this.live?.followStorm(this.followStorm);
      this.syncLayers();
    });
    q("#btn-single-cell").addEventListener("click", () => {
      this.singleCell = !this.singleCell;
      setSingleCell(this.singleCell);
      this.live?.stormSettings();
      this.syncLayers();
    });
    q("#rng-clearing").addEventListener("input", (e) => {
      setClearing(Number((e.target as HTMLInputElement).value));
      // A run that has to start again keeps it.
      if (this.pendingSetup) this.pendingSetup.clearing = clearing();
      this.live?.stormSettings();
      this.syncClearing();
    });
    const setWalk = (on: boolean) => {
      this.walkPace = on;
      this.renderer?.setWalkMode(on);
      this.syncLayers();
    };
    const setSound = (on: boolean) => {
      // Browsers only start sound from a click or key press, which is what calls this.
      this.soundOn = this.renderer ? this.renderer.setSoundEnabled(on) : false;
      this.syncLayers();
    };
    q("#btn-walk")?.addEventListener("click", () => setWalk(!this.walkPace));
    q("#btn-sound")?.addEventListener("click", () => setSound(!this.soundOn));
    q("#btn-speaker-safe")?.addEventListener("click", () => {
      this.speakerSafe = !this.speakerSafe;
      this.renderer?.setSpeakerSafe(this.speakerSafe);
      this.syncLayers();
    });
    q("#rng-volume")?.addEventListener("input", (e) => {
      this.soundVolume = Math.min(1, Math.max(0, Number((e.target as HTMLInputElement).value) / 100));
      this.renderer?.setSoundVolume(this.soundVolume);
    });
    q("#btn-to-rain")?.addEventListener("click", () => {
      const core = this.renderer?.rainCoreNormalised();
      if (!core || !this.renderer) return;
      this.renderer.teleportTo(core.xn, core.yn, 2);
      this.refreshPlayerHud();
    });
    q("#btn-conditions").addEventListener("click", () => {
      this.conditions.setOn(!this.conditions.on);
      this.syncLayers();
    });
    q("#btn-hide-ui").addEventListener("click", () => this.setPanelsHidden(true));
    q("#btn-picture").addEventListener("click", () => void this.savePicture());
    q("#btn-keys").addEventListener("click", () => this.setKeysHelp(true));
    q("#btn-keys-close").addEventListener("click", () => this.setKeysHelp(false));
    q("#keys-help").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this.setKeysHelp(false);
    });

    const shortcuts: Record<string, () => void> = {
      Space: () => q("#btn-pause").click(),
      KeyT: toggleTools,
      KeyM: () => q("#btn-radar2d").click(),
      KeyF: () => setWalk(!this.walkPace),
      KeyN: () => setSound(!this.soundOn),
      KeyC: () => q("#btn-conditions").click(),
      KeyH: () => this.setPanelsHidden(!this.viewport.classList.contains("bare")),
      KeyP: () => void this.savePicture(),
      BracketLeft: () => this.changeSpeed(-1),
      BracketRight: () => this.changeSpeed(1),
    };
    window.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!this.simScreen.classList.contains("active")) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [contenteditable]")) return;
      const act = e.key === "?" ? () => this.setKeysHelp(q("#keys-help").classList.contains("hidden")) : shortcuts[e.code];
      if (!act) return;
      e.preventDefault();
      // A key that is held down counts once.
      if (!e.repeat) act();
    });
    // A slider or list that was used with the mouse gives the keys back to the view.
    let byMouse = false;
    this.simScreen.addEventListener("pointerdown", () => (byMouse = true), true);
    this.simScreen.addEventListener("keydown", () => (byMouse = false), true);
    this.simScreen.addEventListener("change", (e) => {
      const t = e.target as HTMLElement;
      if (byMouse && t.matches("select, input[type=range], input[type=checkbox]")) t.blur();
    });
    q("#sel-repairs").addEventListener("change", () => {
      this.repairs = asPace((q("#sel-repairs") as HTMLSelectElement).value);
      this.syncDamage();
    });
    q("#sel-field").addEventListener("change", () => {
      const v = (q("#sel-field") as HTMLSelectElement).value;
      this.fieldMode = (v || "off") as typeof this.fieldMode;
      this.syncLayers();
    });

    this.bindTeleport();

    const sunSection = this.simScreen.querySelector(
      "#menu-section-sun",
    ) as HTMLDetailsElement | null;
    q("#btn-sim-menu").addEventListener("click", () => {
      this.setSettingsOpen(!this.isDrawerOpen("#sim-menu"));
    });
    q("#btn-sim-menu-close").addEventListener("click", () => {
      this.setSettingsOpen(false);
    });
    q("#sun-clock").addEventListener("click", () => {
      this.setSettingsOpen(true);
      if (sunSection) sunSection.open = true;
      sunSection?.scrollIntoView({ block: "nearest" });
    });
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const leaveConfirm = this.simScreen.querySelector("#leave-sim-confirm");
      if (leaveConfirm && !leaveConfirm.classList.contains("hidden")) {
        this.setLeaveConfirm(false);
        e.preventDefault();
        return;
      }
      // A list or a map tool that uses the key itself has already said so.
      if (e.defaultPrevented) return;
      const close = [
        [!q("#keys-help").classList.contains("hidden"), () => this.setKeysHelp(false)],
        [this.isDrawerOpen("#sim-menu"), () => this.setSettingsOpen(false)],
        [this.isDrawerOpen("#sounding-drawer"), () => this.closeSoundingDrawer()],
        [this.isDrawerOpen("#world-drawer"), () => this.setWorldOpen(false)],
        [this.tools.open, () => this.setToolsOpen(false)],
        [!q("#teleport-panel").classList.contains("hidden"), () => q("#btn-teleport").click()],
        [this.viewport.classList.contains("bare"), () => this.setPanelsHidden(false)],
      ] as const;
      const open = close.find(([is]) => is);
      if (!open || !this.simScreen.classList.contains("active")) return;
      open[1]();
      e.preventDefault();
    });

    const speedEl = q("#sim-speed") as HTMLSelectElement;
    speedEl.addEventListener("change", () => {
      this.simSpeed = asSimSpeed(Number(speedEl.value));
      // Drop surplus catch-up from a faster rate so realtime does not jump.
      this.liveDebt = Math.min(this.liveDebt, this.simSpeedDebtCap());
      if (this.simSpeed !== 1) {
        this.pendingStrikes.length = 0;
        this.renderer?.clearLightning();
        this.radar2d?.setLightning([]);
      }
    });

    const lookEl = q("#cloud-look") as HTMLSelectElement;
    const gainEl = q("#cloud-gain") as HTMLInputElement;
    const sigmaEl = q("#cloud-sigma") as HTMLInputElement;
    const distanceEl = q("#cloud-distance") as HTMLInputElement;
    const sigmaRainEl = q("#cloud-sigma-rain") as HTMLInputElement;
    const erosionEl = q("#cloud-erosion") as HTMLInputElement;
    const erosionIceEl = q("#cloud-erosion-ice") as HTMLInputElement;
    const lightningFreqEl = q("#lightning-freq") as HTMLInputElement;
    const greenHueEl = q("#cloud-green-hue") as HTMLInputElement;
    const fmtKm = (m: number) => `${Math.round(m / 1000)} km`;
    const fmtPct = (v: number) => `${Math.round(v * 100)}%`;
    const showTune = () => {
      const tune = this.renderer?.cloudTune();
      if (!tune) return;
      gainEl.value = String(tune.gain);
      sigmaEl.value = String(tune.sigmaLiquid);
      distanceEl.value = String(tune.lodDistance);
      sigmaRainEl.value = String(tune.sigmaRain);
      erosionEl.value = String(tune.erosionLiquid);
      erosionIceEl.value = String(tune.erosionIce);
      greenHueEl.value = String(tune.greenHue);
      (q("#cloud-gain-val") as HTMLElement).textContent = tune.gain.toFixed(2);
      (q("#cloud-sigma-val") as HTMLElement).textContent = tune.sigmaLiquid.toFixed(4);
      (q("#cloud-distance-val") as HTMLElement).textContent = fmtKm(tune.lodDistance);
      (q("#cloud-sigma-rain-val") as HTMLElement).textContent = tune.sigmaRain.toFixed(4);
      (q("#cloud-erosion-val") as HTMLElement).textContent = tune.erosionLiquid.toFixed(2);
      (q("#cloud-erosion-ice-val") as HTMLElement).textContent = tune.erosionIce.toFixed(2);
      (q("#cloud-green-hue-val") as HTMLElement).textContent = fmtPct(tune.greenHue);
    };
    const pushTune = () => {
      const gain = Number(gainEl.value);
      const sigmaLiquid = Number(sigmaEl.value);
      const lodDistance = Number(distanceEl.value);
      const sigmaRain = Number(sigmaRainEl.value);
      const erosionLiquid = Number(erosionEl.value);
      const erosionIce = Number(erosionIceEl.value);
      const greenHue = Number(greenHueEl.value);
      this.renderer?.setCloudTune({
        gain,
        sigmaLiquid,
        sigmaRain,
        erosionLiquid,
        erosionIce,
        lodDistance,
        greenHue,
      });
      setAdvanced({ lodDistance });
      (q("#cloud-gain-val") as HTMLElement).textContent = gain.toFixed(2);
      (q("#cloud-sigma-val") as HTMLElement).textContent = sigmaLiquid.toFixed(4);
      (q("#cloud-distance-val") as HTMLElement).textContent = fmtKm(lodDistance);
      (q("#cloud-sigma-rain-val") as HTMLElement).textContent = sigmaRain.toFixed(4);
      (q("#cloud-erosion-val") as HTMLElement).textContent = erosionLiquid.toFixed(2);
      (q("#cloud-erosion-ice-val") as HTMLElement).textContent = erosionIce.toFixed(2);
      (q("#cloud-green-hue-val") as HTMLElement).textContent = fmtPct(greenHue);
    };
    lookEl.addEventListener("change", () => {
      this.renderer?.setCloudLook(lookEl.value);
      showTune();
    });
    for (const el of [
      gainEl,
      sigmaEl,
      distanceEl,
      sigmaRainEl,
      erosionEl,
      erosionIceEl,
      greenHueEl,
    ]) {
      el.addEventListener("input", pushTune);
    }
    lightningFreqEl.addEventListener("input", () => {
      this.lightningFreq = Number(lightningFreqEl.value);
      (q("#lightning-freq-val") as HTMLElement).textContent = Math.round(this.lightningFreq * 100) + "%";
    });
    const strikeAuto = q("#strike-auto") as HTMLInputElement;
    const strikeStrength = q("#strike-strength") as HTMLInputElement;
    strikeAuto.addEventListener("change", () => {
      strikeStrength.disabled = strikeAuto.checked;
    });
    strikeStrength.addEventListener("input", () => {
      (q("#strike-strength-val") as HTMLElement).textContent = Math.round(Number(strikeStrength.value) * 100) + "%";
    });
    q("#btn-strike").addEventListener("click", () => {
      const kind = (q("#strike-kind") as HTMLSelectElement).value as LightningKind | "random" | "chain";
      const struck = this.renderer?.strikeNow(kind, strikeAuto.checked ? undefined : Number(strikeStrength.value), undefined, this.flashes.powerNear() ?? undefined);
      if (struck === false) {
        // Lightning only comes out of storm cloud, so before one has formed there is nothing to strike from.
        const btn = q("#btn-strike") as HTMLButtonElement;
        const label = btn.dataset.label ?? btn.textContent ?? "";
        btn.dataset.label = label;
        btn.textContent = "No storm cloud yet";
        window.setTimeout(() => (btn.textContent = label), 1600);
      }
    });
    const liveHour = q("#live-hour") as HTMLInputElement;
    const liveLat = q("#live-lat") as HTMLInputElement;
    const liveMonth = q("#live-month") as HTMLInputElement;
    const liveDay = q("#live-day") as HTMLInputElement;

    const applyLiveSun = (ev?: Event) => {
      if (!this.solver) return;
      // The sun runs on storm time: it pauses and speeds up with the simulation.
      const radiation: Partial<RadiationOptions> = {
        latitudeDeg: Number(liveLat.value),
        month: Number(liveMonth.value),
        diurnalSpeed: diurnalSpeedFor(DAY_LENGTHS[Number(liveDay.value)]),
      };
      // Only the Hour slider may move the clock. Other sliders must not
      // overwrite the sim's hour with the (slightly older) displayed one.
      if (ev?.target === liveHour) radiation.solarHour = Number(liveHour.value);
      this.solver.setRadiation(radiation);
      this.live?.radiation(radiation);
      this.syncSunUi(false);
    };

    liveHour.addEventListener("pointerdown", () => {
      this.scrubbingSolar = true;
    });
    liveHour.addEventListener("pointerup", () => {
      this.scrubbingSolar = false;
    });
    liveHour.addEventListener("pointercancel", () => {
      this.scrubbingSolar = false;
    });
    liveHour.addEventListener("pointerleave", () => {
      this.scrubbingSolar = false;
    });
    liveHour.addEventListener("input", applyLiveSun);
    liveLat.addEventListener("input", applyLiveSun);
    liveMonth.addEventListener("input", applyLiveSun);
    liveDay.addEventListener("input", applyLiveSun);

    const advHost = this.simScreen.querySelector(
      "#advanced-settings-host",
    ) as HTMLElement | null;
    if (advHost) {
      this.advancedSync = mountAdvancedSettingsUI(advHost, () => {
        this.applyAdvancedSettings();
        const dist = getAdvanced().lodDistance;
        const distInput = q("#cloud-distance") as HTMLInputElement | null;
        const distVal = q("#cloud-distance-val") as HTMLElement | null;
        if (distInput) distInput.value = String(dist);
        if (distVal) distVal.textContent = `${Math.round(dist / 1000)} km`;
      });
      this.applyAdvancedSettings();
    }

    const applyFrontsBtn = q("#btn-apply-fronts");
    applyFrontsBtn.addEventListener("click", () => {
      if (!this.frontEditor) return;
      this.applyFronts(this.frontEditor.getSetup());
    });

    this.soundingFeed = bindSoundingFeed(this.simScreen, "snd", (state) => {
      this.onSoundingFeedChange(state.edges, state.synopticModel);
    });

    q("#btn-apply").addEventListener("click", () => {
      this.applyEdgeSoundings();
    });

    q("#btn-export").addEventListener("click", () => {
      this.syncSoundingFromEditors();
      const text = this.creator?.exportText("stormforge") ?? "";
      const blob = new Blob([text], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "stormforge_sounding.txt";
      a.click();
      URL.revokeObjectURL(a.href);
    });

    q("#btn-default").addEventListener("click", () => {
      this.creator?.resetDefault();
      if (this.creator) this.syncFreezingLevel();
    });

    // -- Save ------------------------------------------------------------------
    q("#btn-save").addEventListener("click", () => {
      this.saveToDisk();
    });

    // -- Load -----------------------------------------------------------------
    const loadFileInput = this.simScreen.querySelector(
      "#load-file",
    ) as HTMLInputElement;
    loadFileInput?.addEventListener("change", () => {
      const file = loadFileInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result ?? "");
        loadFileInput.value = "";
        this.loadFromText(text);
      };
      reader.readAsText(file);
    });
  }

  private setToolsOpen(open: boolean): void {
    if (this.tools.open === open) return;
    this.tools.setOpen(open);
    this.simScreen.querySelector("#btn-tools")!.classList.toggle("active", open);
    // In the 3D view the maps keep whatever tool they had; putting theirs down would close this panel.
    if (!open || this.showRadar2d) this.radar2d?.setPlacing(open);
    if (!open) return;
    // Both sit in the same corner.
    if (!this.simScreen.querySelector("#teleport-panel")!.classList.contains("hidden")) {
      (this.simScreen.querySelector("#btn-teleport") as HTMLElement).click();
    }
  }

  private toolScene(): ToolScene | null {
    if (!this.solver || !this.renderer) return null;
    return {
      grid: this.solver.grid,
      renderer: this.renderer,
      land: () => this.surfaceOf(this.pendingSetup),
      part: this.landPart,
      echoes: () => this.radar2d?.echoes(),
      paused: this.paused,
    };
  }

  private useTool(use: ToolUse): void {
    if (this.sessionMode !== "live" || !this.solver || !this.live) return;
    const { tool, at } = use;
    this.heldStale = true;
    if (tool === "bubble") {
      const g = this.solver.grid;
      this.live.bubble(use.strength, at, use.radiusM / Math.min(g.xExtent, g.yExtent, g.zTop));
    } else if (tool === "tornado") {
      this.live.onTornadoRefused = () =>
        getToggles().enableTornadoes ? this.tools.answered("tornado", false) : this.tools.say(TORNADOES_OFF);
      this.live.tornado(Number((this.simScreen.querySelector("#tornado-strength") as HTMLSelectElement).value), use.spin, at);
    } else if (tool === "lightning") {
      const p = this.landPart ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
      const struck = this.renderer?.strikeNow("random", use.strength, {
        xn: (at.x - p.x0) / (p.x1 - p.x0),
        yn: (at.y - p.y0) / (p.y1 - p.y0),
      }, this.flashes.powerNear() ?? undefined);
      if (struck === false) this.tools.answered("lightning", false);
    } else {
      this.live.onStirred = (kind, changed) => this.tools.answered(kind, changed);
      this.live.stir(stirAction({ ...use, tool }));
    }
  }

  private bindTeleport(): void {
    const panel = this.simScreen.querySelector("#teleport-panel") as HTMLElement;
    const map = this.simScreen.querySelector("#teleport-map") as HTMLCanvasElement;
    const alt = this.simScreen.querySelector("#teleport-alt") as HTMLInputElement;
    const altVal = this.simScreen.querySelector("#teleport-alt-val") as HTMLElement;
    const btn = this.simScreen.querySelector("#btn-teleport") as HTMLElement;

    btn.addEventListener("click", () => {
      const open = panel.classList.toggle("hidden") === false;
      btn.classList.toggle("active", open);
      if (open) this.setToolsOpen(false);
      if (!open || !this.renderer) return;
      const st = this.renderer.playerState();
      alt.value = String(Math.round(st.altitudeM));
      altVal.textContent = `${Math.round(st.altitudeM)} m`;
      this.drawTeleportMap();
      this.refreshPlayerHud();
    });

    alt.addEventListener("input", () => {
      altVal.textContent = `${alt.value} m`;
      if (!this.renderer) return;
      const st = this.renderer.playerState();
      this.renderer.teleportTo(st.xn, st.yn, Number(alt.value));
      this.drawTeleportMap();
      this.refreshPlayerHud();
    });

    map.addEventListener("click", (e) => {
      if (!this.renderer) return;
      const r = map.getBoundingClientRect();
      const xn = (e.clientX - r.left) / Math.max(1, r.width);
      const yn = 1 - (e.clientY - r.top) / Math.max(1, r.height);
      this.renderer.teleportTo(xn, yn, Number(alt.value));
      this.drawTeleportMap();
      this.refreshPlayerHud();
    });
  }

  private drawTeleportMap(): void {
    const map = this.simScreen.querySelector("#teleport-map") as HTMLCanvasElement | null;
    const ctx = map?.getContext("2d");
    if (!map || !ctx || !this.renderer) return;
    const w = map.width;
    const h = map.height;
    const spanM = (this.pendingSetup?.extentXKm ?? 64) * 1000;
    drawMapBase(ctx, w, h, this.surfaceOf(this.pendingSetup), spanM, this.landPart, null, [spanM, (this.pendingSetup?.extentYKm ?? 64) * 1000]);
    const p = this.renderer.playerState();
    drawViewer(ctx, p.xn * w, (1 - p.yn) * h, p.facingDeg);
  }

  private refreshPlayerHud(): void {
    if (!this.renderer) return;
    const p = this.renderer.playerState();
    this.radar2d?.setViewer(p.xn, p.yn, p.facingDeg);
    const east = p.eastM / 1000;
    const north = p.northM / 1000;
    const fmt = (km: number, pos: string, neg: string) =>
      `${Math.abs(km).toFixed(1)} km ${km >= 0 ? pos : neg}`;
    const place = `${fmt(east, "E", "W")} · ${fmt(north, "N", "S")} · ${Math.round(p.altitudeM)} m`;
    const where = this.simScreen.querySelector("#player-where");
    if (where) where.textContent = `${place} · facing ${compass(p.facingDeg)}`;
    const spot = this.simScreen.querySelector("#teleport-where");
    if (spot && !this.simScreen.querySelector("#teleport-panel")?.classList.contains("hidden")) {
      spot.textContent = place;
      this.drawTeleportMap();
    }
    this.refreshWeatherHud();
  }

  /** Where to read the air for the conditions card, or null when it needs nothing now. */
  private airWanted(now: number): AirRequest | null {
    if (!this.renderer || this.showRadar2d || !this.conditions.on || now - this.airAsk.at < 250) return null;
    const p = this.renderer.playerState();
    return { xn: p.xn, yn: p.yn, agl: p.altitudeM, land: p.landM };
  }

  private refreshConditions(h: ReturnType<CloudRainRenderer["weatherHud"]>): void {
    const { air } = this;
    // The solver does not hold the wind of a tornado itself, only of the storm around it.
    const twist = 1 - Math.min(1, Math.max(0, (h.aglM - 500) / 1500));
    const e = air ? air.u + h.twistE * twist : h.windE;
    const n = air ? air.v + h.twistN * twist : h.windN;
    this.conditions.update({
      air,
      windMs: Math.hypot(e, n),
      windFromDeg: (Math.atan2(-e, -n) * 180) / Math.PI,
      aglM: h.aglM,
    });
  }

  /** Rain, hail, wind and the last thunder, a few times a second. */
  private refreshWeatherHud(): void {
    if (!this.renderer) return;
    const now = performance.now();
    if (now - this.wxHudMs < 250) return;
    this.wxHudMs = now;
    const h = this.renderer.weatherHud();
    this.refreshConditions(h);
    const wind =
      h.windMs < 0.5
        ? "calm"
        : `wind ${h.windMs.toFixed(0)} m/s from ${compass(h.windFromDeg)}`;
    const precip =
      h.vis < 0.03
        ? h.nearRain
          ? `dry here · rain ${h.nearRain.km < 10 ? h.nearRain.km.toFixed(1) : h.nearRain.km.toFixed(0)} km ${compass(h.nearRain.deg)} (Go to rain)`
          : "dry here"
        : h.rate < 0.05
          ? "drizzle"
          : `${h.dbz.toFixed(0)} dBZ · ${h.rate < 10 ? h.rate.toFixed(1) : h.rate.toFixed(0)} mm/h` +
            (h.hailCm > 0 ? ` · hail ${h.hailCm.toFixed(1)} cm` : "");
    const lying = h.snowCm >= 0.3 ? `${h.snowCm < 10 ? h.snowCm.toFixed(1) : h.snowCm.toFixed(0)} cm of snow lying` : "";
    const snowing = h.snow > 0.04 ? (h.snow > 0.6 ? "heavy snow" : h.snow > 0.25 ? "snow" : "light snow") : "";
    const parts = snowing ? [snowing, ...(h.rate >= 0.05 ? [precip] : [])] : [precip];
    if (lying) parts.push(lying);
    const wxEl = this.simScreen.querySelector("#wx-hud");
    // The conditions card has the wind.
    if (this.sessionMode !== "live" || !this.conditions.on) parts.push(wind);
    if (wxEl) wxEl.textContent = parts.join(" · ");
    const torEl = this.simScreen.querySelector("#tornado-hud") as HTMLElement | null;
    const tor = this.renderer.tornadoSight();
    const goBtn = this.simScreen.querySelector("#btn-to-tornado") as HTMLButtonElement | null;
    if (goBtn) goBtn.disabled = !tor;
    if (torEl) {
      torEl.hidden = !tor;
      if (!tor && performance.now() < this.tornadoRefusedUntil) {
        torEl.hidden = false;
        torEl.textContent = getToggles().enableTornadoes
          ? "No tornado yet: there is no low cloud for it to hang from"
          : TORNADOES_OFF;
      }
      if (tor) {
        const s = tor.state;
        const at = `${(tor.dist / 1000).toFixed(1)} km ${compass(tor.deg)}`;
        const width = s.width < 1000 ? `${Math.round(s.width / 10) * 10} m` : `${(s.width / 1000).toFixed(1)} km`;
        torEl.textContent = s.onGround
          ? `🌪 Tornado EF${Math.max(0, efClass(s.wind))} · ${s.wind.toFixed(0)} m/s · ${width} wide · ${s.spin > 0 ? "anticlockwise" : "clockwise"}${s.rain >= 0.6 ? " · rain-wrapped" : ""} · ${at}`
          : `Funnel cloud · ${at}`;
      }
    }
    this.showTownNews();
    const thEl = this.simScreen.querySelector("#thunder-hud") as HTMLElement | null;
    if (thEl) {
      const t = h.thunder;
      const show = !!t && t.age < 30 + t.len;
      thEl.hidden = !show;
      if (show && t) {
        const through =
          t.rain > 0.6 ? " · through rain" : t.cloud > 1.2 ? " · through cloud" : "";
        thEl.textContent = `⚡ ${t.name} · ${t.rmin.toFixed(1)} km · ${t.alt.toFixed(1)} km up · heard ${t.delay.toFixed(1)} s after the flash${through}`;
      }
    }
  }

  private syncSunUi(fromSolver = true): void {
    if (!this.solver) return;
    const rad = this.solver.radiation;
    const st = this.solver.getSolarStatus();
    const sun = sunDirection(rad.latitudeDeg, rad.month, rad.solarHour);
    this.renderer?.setSun(st.sunFrac, sun);
    this.renderer?.setSunPhase(rad.solarHour < 12);
    const g = this.solver.grid;
    const anvilK = Math.min(
      g.nz - 1,
      Math.max(0, Math.round(g.lv.faceOf(8000))),
    );
    this.renderer?.setEnvironmentWind(
      this.solver.fields.u0[anvilK],
      this.solver.fields.v0[anvilK],
    );
    this.renderer?.setSurfaceWind(this.solver.fields.u0[0], this.solver.fields.v0[0]);
    const clockEl = this.simScreen.querySelector("#sun-clock") as HTMLElement;
    clockEl.textContent = `${st.clock} · ${st.label}`;
    this.radar2d?.setLatitude(rad.latitudeDeg);
    clockEl.classList.toggle("night", !st.isDay);

    const day = dayLengthIndex(24 / rad.diurnalSpeed);
    (this.simScreen.querySelector("#live-day-val") as HTMLElement).textContent = `${DAY_LENGTHS[day]} h`;
    if (fromSolver && !this.scrubbingSolar) {
      (this.simScreen.querySelector("#live-day") as HTMLInputElement).value = String(day);
      const liveHour = this.simScreen.querySelector(
        "#live-hour",
      ) as HTMLInputElement;
      const liveLat = this.simScreen.querySelector(
        "#live-lat",
      ) as HTMLInputElement;
      const liveMonth = this.simScreen.querySelector(
        "#live-month",
      ) as HTMLInputElement;
      liveHour.value = String(rad.solarHour);
      liveLat.value = String(Math.round(rad.latitudeDeg));
      liveMonth.value = String(rad.month);
      (
        this.simScreen.querySelector("#live-hour-val") as HTMLElement
      ).textContent = formatSolarClock(rad.solarHour);
      (
        this.simScreen.querySelector("#live-lat-val") as HTMLElement
      ).textContent = `${Math.round(rad.latitudeDeg)}°`;
      (
        this.simScreen.querySelector("#live-month-val") as HTMLElement
      ).textContent = MONTH_NAMES[rad.month - 1] ?? String(rad.month);
    } else {
      (
        this.simScreen.querySelector("#live-hour-val") as HTMLElement
      ).textContent = formatSolarClock(rad.solarHour);
      (
        this.simScreen.querySelector("#live-lat-val") as HTMLElement
      ).textContent = `${Math.round(rad.latitudeDeg)}°`;
      (
        this.simScreen.querySelector("#live-month-val") as HTMLElement
      ).textContent = MONTH_NAMES[rad.month - 1] ?? String(rad.month);
    }
  }

  private async startRun(values: SetupValues, loaded = false): Promise<void> {
    this.worldAsk++;
    // An edit of the last run's fronts must not reach this one.
    window.clearTimeout(this.frontsApplyTimer);
    this.frontsApplyTimer = 0;
    const world = readWorld(values.world);
    let largeScale: LargeScaleFrame | null = null;
    if (world?.on && !worldObstacle(values.wrapEdges === true, values.extentXKm ?? 64, values.extentYKm ?? 64)) {
      const air = await this.prepareWorld(values, world, loaded);
      if (air === "stop") {
        this.pendingLoadSave = null;
        if (this.worldOn && !this.model.following) void this.setWorld(false);
        return;
      }
      largeScale = air?.frame ?? null;
      if (air?.sounding?.length) {
        values = { ...values, sounding: air.sounding, boundaries: undefined };
      }
    }
    if (!largeScale) this.model.release();
    this.worldOn = !!largeScale;
    this.worldReach = 0;
    this.frontsHeld = false;
    if (world) this.worldPlace = { lon: world.lon, lat: world.lat };
    else this.worldPlace.lat = clampLat(values.latitudeDeg, values.latitudeDeg < 0);
    if (largeScale) this.sendWorldFrames();
    this.runName = values.name;
    this.bubbleStrength = values.bubbleStrength;
    this.setToolsOpen(false);
    this.tools.setWarmth(values.bubbleStrength);
    this.pendingSetup = values;
    if (!this.damageChosen) this.showDamage = !!values.towns?.length;
    this.outputIntervalSec = Math.max(0.5, values.outputIntervalSec);
    this.frameStore = null;
    this.batchCancel = false;
    document.title = `Stormforge — ${this.runName}`;
    (this.simScreen.querySelector("#sim-run") as HTMLElement).textContent =
      this.runName;

    const grid = runGrid(values);
    const fixed = this.landIsPainted();
    this.followStorm = values.followStorm === true && !fixed;
    this.singleCell = values.singleCell === true;
    setSingleCell(this.singleCell);
    setClearing(values.clearing ?? 0);
    this.syncClearing();
    const single = this.simScreen.querySelector("#btn-single-cell") as HTMLButtonElement;
    single.classList.toggle("active", this.singleCell);
    single.setAttribute("aria-pressed", String(this.singleCell));
    single.disabled = !singleCellFits(grid, values.hydrostatic === true);
    const follow = this.simScreen.querySelector("#btn-follow-storm") as HTMLButtonElement | null;
    if (follow) {
      follow.classList.toggle("active", this.followStorm);
      follow.disabled = fixed;
      follow.title = fixed
        ? "Not available with custom land: the land stays in place"
        : "Move the domain with the storm so it stays in view";
    }

    this.sounding =
      values.sounding?.length > 0
        ? values.sounding.map((l) => ({ ...l }))
        : defaultSounding(values.zTop, Math.max(20, values.nz + 1));
    this.boundaries = values.boundaries
      ? cloneBoundarySoundings(values.boundaries)
      : defaultBoundarySoundings(this.sounding);
    this.boundaries.synopticModel = !!(
      values.synopticModelFeed || values.boundaries?.synopticModel
    );
    this.solver = await this.createSolver(grid);
    this.synoptic = values.synoptic;
    const synoptic = this.runSynoptic();
    const surface = this.surfaceOf(values);
    this.solver.rebuild(grid, this.sounding, {
      bubbleStrength: values.bubbleStrength,
      bubbleRadiusFrac: BUBBLE_RADIUS_FRAC * (values.bubbleWidth ?? 1),
      bubbleAt: values.bubbleAt,
      synoptic,
      surface,
      boundaries: this.boundaries,
    });
    this.solver.hydrostatic = values.hydrostatic ? "on" : "off";
    const radiation = {
      enabled: true,
      latitudeDeg: values.latitudeDeg,
      month: values.month,
      solarHour: values.startHour,
      diurnalSpeed: diurnalSpeedFor(DAY_LENGTHS[dayLengthIndex(values.dayLengthH)]),
    };
    this.solver.setRadiation(radiation);
    this.liveDebt = 0;
    this.liveFedAt = performance.now();
    this.liveSinceView = 0;
    this.liveDth = null;
    this.liveCloud = null;
    this.liveVolumeSeen = false;
    this.liveRetry = 0;
    this.runNoticeClosed = "";
    this.liveNestGridKey = "";
    this.simFronts = [];
    this.lastEditorSetup = null;
    this.pendingStrikes = [];
    this.air = null;
    this.heldStale = false;
    this.livePayload = {
      grid: {
        nx: grid.nx,
        ny: grid.ny,
        nz: grid.nz,
        zTop: grid.zTop,
        xExtent: grid.xExtent,
        yExtent: grid.yExtent,
        wrap: grid.wrap,
        layers: grid.lv.plan,
        clearAir: grid.clearAir,
      },
      sounding: this.sounding,
      opts: {
        bubbleStrength: values.bubbleStrength,
        bubbleRadiusFrac: BUBBLE_RADIUS_FRAC * (values.bubbleWidth ?? 1),
        bubbleAt: values.bubbleAt,
        synoptic,
        surface,
        boundaries: this.boundaries,
        largeScale,
      },
      radiation,
      clockPaused: this.clockPaused,
      hydrostatic: values.hydrostatic ? "on" : "off",
    };
    this.ensureLive().rebuild(this.livePayload);
    if (this.followStorm) {
      this.solver.setFollowStorm(true);
      this.live?.followStorm(true);
    }
    this.syncSunUi(true);

    this.setup.hide();
    this.simScreen.classList.add("active");
    this.sessionMode = values.runMode === "batch" ? "batching" : "live";
    this.setPaused(values.runMode === "batch");
    this.setClockPaused(false);
    this.showClouds = true;
    this.showRadar3d = false;
    this.showRadar2d = false;
    this.showSurfaceWinds = false;
    this.showDroplets = true;
    this.mapProduct = "refl";
    this.mapBucket = -1;
    this.mapPackedProduct = null;
    this.syncSessionControls();

    // Wait for CSS layout so canvases/viewport get real non-zero sizes
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.mountSimView(grid, values.zTop);
        this.applyRunSurface(grid, values);
      });
    });
  }

  /**
   * Main-thread mirror for controls/metadata. Live physics runs in the worker
   * (WebGPU for storm-scale, CPU otherwise).
   */
  private async createSolver(grid: Grid3D): Promise<SimBackend> {
    return new LiveMeta(grid);
  }

  /** Height of the 0 °C level above ground from the current sounding, in metres. */
  private freezingHeightAgl(): number | null {
    const levels = this.sounding;
    if (!levels || levels.length < 2) return null;
    // Sounding editors keep levels ordered, but never assume it.
    const sorted = [...levels].sort((a, b) => a.z - b.z);
    const target = 273.15;
    // Freezing right at the surface: precipitation arrives as snow.
    if (sorted[0].T <= target) return 0;
    for (let n = 1; n < sorted.length; n++) {
      const a = sorted[n - 1];
      const b = sorted[n];
      if (b.T === a.T) continue;
      if ((a.T - target) * (b.T - target) <= 0) {
        const t = (target - a.T) / (b.T - a.T);
        return a.z + Math.min(1, Math.max(0, t)) * (b.z - a.z);
      }
    }
    return null;
  }

  private syncFreezingLevel(): void {
    this.renderer?.setFreezingLevel(this.freezingHeightAgl());
  }

  /** Close the Maps 2D instrument (Close button / Esc) and restore 3D chrome. */
  private closeMaps2d(): void {
    if (!this.showRadar2d) return;
    this.showRadar2d = false;
    this.syncLayers();
    if (this.sessionMode === "playback") {
      // Recordings hold cloud and radar only.
      this.renderer?.clearTornadoes();
      this.renderer?.updateHailSize(null);
      this.radar2d?.setTornadoes({ tracks: [], now: [] });
      this.showPlaybackFrame(this.playbackIndex);
    }
  }

  /** Where the power is out and how much of a city is broken. */
  private showTownNews(): void {
    const now = performance.now();
    if (now - this.townNewsMs < 1000) return;
    this.townNewsMs = now;
    const el = this.simScreen.querySelector("#town-hud") as HTMLElement | null;
    if (!el) return;
    const news = (this.renderer?.townState() ?? []).map((t) => {
      const say: string[] = [];
      if (t.dark.length) say.push(t.dark.length === t.suburbs ? "power out everywhere" : `power out in ${t.dark.length > 3 ? `${t.dark.length} of ${t.suburbs} suburbs` : t.dark.join(", ")}`);
      if (t.broken > 0) say.push(`${t.broken < 0.01 ? "under 1" : Math.round(t.broken * 100)}% of the city damaged`);
      return `${t.name}: ${say.join(" · ")}`;
    });
    el.hidden = !news.length;
    el.textContent = news.slice(0, 2).join("  |  ");
  }

  /** Shows the Damage switch and tells the 3D view about it. */
  private syncDamage(): void {
    const btn = this.simScreen.querySelector("#btn-damage");
    btn?.classList.toggle("active", this.showDamage);
    btn?.setAttribute("aria-pressed", String(this.showDamage));
    this.simScreen.querySelector("#repairs-field")?.classList.toggle("hidden", !this.showDamage || !this.pendingSetup?.towns?.length);
    const pace = this.simScreen.querySelector("#sel-repairs") as HTMLSelectElement | null;
    if (pace) pace.value = this.repairs;
    this.renderer?.setRepairs(this.repairs);
    this.renderer?.setDamage(this.showDamage);
  }

  /** Gives the 3D view the painted land again, after its grid or the part it shows has changed. */
  private syncLand(part: NestRect | null = this.landPart): void {
    this.landPart = part;
    this.renderer?.setLand(this.surfaceOf(this.pendingSetup), part, this.landClimate());
  }

  /** Warmth and dampness of the air at the ground, which decide what the painted land looks like. */
  private landClimate(): LandClimate {
    const low = this.sounding?.reduce((a, b) => (b.z < a.z ? b : a));
    if (!low) return MILD;
    const t = low.T - 273.15;
    const td = Math.min(t, low.Td - 273.15);
    const vapour = (c: number) => Math.exp((17.625 * c) / (243.04 + c));
    return { tempC: t, humidity: vapour(td) / vapour(t) };
  }

  /** Painted land stays where it is, so the 3D area cannot travel with the storm over it. */
  private landIsPainted(): boolean {
    const s = this.pendingSetup;
    return !!s?.towns?.length || !!s?.roads?.length || landIsPainted(this.surfaceOf(s));
  }

  private surfaceOf(values: SetupValues | null): SurfaceSpec | null {
    if (!values) return null;
    if (
      !values.terrain &&
      !values.water &&
      !values.kind &&
      !values.soil &&
      !values.veg &&
      !values.nest &&
      !values.towns?.length &&
      !values.roads?.length
    ) {
      return null;
    }
    return {
      terrain: values.terrain,
      water: values.water,
      kind: values.kind,
      waterTemp: values.waterTemp,
      soil: values.soil,
      veg: values.veg,
      sstC: values.sstC,
      nest: values.nest ?? null,
      towns: values.towns,
      roads: values.roads,
    };
  }

  /** Show the nest in 3D, and offer Parent / Nest on the map. */
  private applyRunSurface(parent: Grid3D, values: SetupValues): void {
    const nest = values.nest ? normalizeNest(values.nest) : null;
    const shown = nest ? nestGrid(parent, nest) : parent;
    if (nest && this.renderer) {
      this.renderer.setGrid(shown);
      this.renderer.resize();
    }
    this.syncLand(nest);
    this.renderer?.goToTown();
    this.radar2d?.setLand(this.surfaceOf(values), parent.xExtent, parent.yExtent);
    this.radar2d?.setDomains(
      {
        nx: parent.nx,
        ny: parent.ny,
        xExtent: parent.xExtent,
        yExtent: parent.yExtent,
      },
      nest
        ? {
            nx: shown.nx,
            ny: shown.ny,
            xExtent: shown.xExtent,
            yExtent: shown.yExtent,
            x0: nest.x0,
            y0: nest.y0,
            x1: nest.x1,
            y1: nest.y1,
          }
        : null,
    );
    if (values.runMode === "batch" && nest) this.radar2d?.selectDomain("nest");
  }

  /** Draw whatever cloud is already in the solver, without waiting on the worker. */
  private showSolverClouds(): void {
    if (!this.solver || !this.renderer || !this.showClouds || this.showRadar2d) return;
    try {
      const st = this.solver.cloudRainStats();
      this.renderer.updateVolume((out) => {
        this.solver?.packVolumeRGBA(out);
      }, st.cloudMax, st.rainMax, true);
      this.liveCloud = st;
    } catch (err) {
      console.error("Stormforge cloud pack failed", err);
    }
  }

  private mountSimView(grid: Grid3D, zTop: number): void {
    this.viewport.querySelectorAll("canvas").forEach((c) => {
      if (c.parentElement === this.viewport) c.remove();
    });
    this.radar2d?.dispose();
    this.radar2d = null;
    this.renderer?.dispose();
    this.renderer = this.spareView ?? new CloudRainRenderer();
    this.spareView = null;
    this.renderer.attach(this.viewport);
    const altInput = this.simScreen.querySelector(
      "#teleport-alt",
    ) as HTMLInputElement;
    altInput.max = String(Math.max(20, Math.round(zTop) - 2));
    altInput.value = "2";
    (
      this.simScreen.querySelector("#teleport-alt-val") as HTMLElement
    ).textContent = "2 m";
    this.renderer.setGrid(grid);
    this.renderer.resize();
    this.syncFreezingLevel();
    this.radar2d = new Radar2DView(this.viewport);
    this.radar2d.setGrid(grid.nx, grid.ny, grid.xExtent, grid.yExtent);
    // The maps remember what was open last time.
    this.mapProduct = this.radar2d.getProduct();
    this.radar2d.setOnProductChange((id) => {
      this.mapProduct = id;
      if (this.sessionMode === "playback") {
        this.showPlaybackFrame(this.playbackIndex);
      }
    });
    this.radar2d.setOnBubble((at: MapSpot) => this.tools.useWhole(at));
    this.radar2d.setOnPlacing((on) => this.setToolsOpen(on));
    this.radar2d.setBubbleRadius(this.tools.radiusM());
    this.radar2d.setOnClose(() => this.closeMaps2d());
    this.radar2d.setOnWindsToggle(() => {
      (this.simScreen.querySelector("#btn-winds") as HTMLElement).click();
    });
    this.radar2d.setDepth(zTop);
    this.renderer.setRadarDetail(this.radar2d.getDetail());
    this.radar2d.setVisible(false);
    this.radar2d.setWindsVisible(false);
    this.renderer.setWindsVisible(false);
    this.renderer.setDropletsVisible(this.showDroplets);
    // The mouse wheel zooms; keep the Field of view setting following it.
    this.renderer.onFovChange = (fov) => {
      setAdvanced({ fov });
      this.advancedSync?.syncFromStore();
    };
    this.syncDamage();
    this.renderer.setWalkMode(this.walkPace);
    this.renderer.setSpeakerSafe(this.speakerSafe);
    this.renderer.setSoundVolume(this.soundVolume);
    if (this.soundOn) this.soundOn = this.renderer.setSoundEnabled(true);
    this.simScreen.querySelector("#btn-sound")?.classList.toggle("active", this.soundOn);
    this.simScreen.querySelector("#btn-walk")?.classList.toggle("active", this.walkPace);
    this.applyAdvancedSettings();
    this.mapBucket = -1;
    this.mapPackedProduct = null;

    this.creator?.dispose();
    this.creator = new SoundingCreator({ compact: true });
    this.creator.setZTop(zTop);
    this.creator.setLevels(this.sounding);
    // A restart with this sounding starts with the bubble it needs.
    this.creator.onPreset = (width) => {
      if (this.pendingSetup) this.pendingSetup.bubbleWidth = width;
    };
    this.creator.onChange = () => {
      this.syncFreezingLevel();
    };
    const creatorHost = this.simScreen.querySelector(
      "#creator-host",
    ) as HTMLElement;
    creatorHost.innerHTML = "";
    creatorHost.appendChild(this.creator.root);

    // Front editor for the running simulation. It starts from the pattern the
    // run was launched with and can change it while the simulation runs.
    const frontsHost = this.simScreen.querySelector(
      "#fronts-editor-host",
    ) as HTMLElement | null;
    this.frontEditor?.root.remove();
    this.frontEditor = new SynopticEditor({
      compact: true,
      embedded: true,
      setup: this.synoptic,
    });
    this.frontEditor.onChange = (setup) => {
      this.scheduleFrontsApply(setup);
    };
    frontsHost?.appendChild(this.frontEditor.root);

    this.worldPanel?.dispose();
    this.worldPanel = new SynopticPanel({ model: this.model, live: true, onToggle: (on) => void this.setWorld(on) });
    const parent = this.solver!.grid;
    this.worldPanel.setRun({
      month: this.solver!.radiation.month, hour: this.solver!.radiation.solarHour, xKm: parent.xExtent / 1000, yKm: parent.yExtent / 1000, wrapped: parent.wrap,
    });
    this.worldPanel.restore(
      {
        seed: this.model.setup?.seed ?? readWorld(this.pendingSetup?.world)?.seed ?? 1,
        hours: 0, ...this.worldPlace, on: this.worldOn, calm: this.model.setup?.calm, km: this.model.setup?.km, domain: this.model.setup?.domain,
      },
      this.solver!.radiation.month,
    );
    this.simScreen.querySelector("#world-host")!.replaceChildren(this.worldPanel.root);
    this.setWorldOpen(false);
    this.pushFrontsToMap();

    this.loadedBoundaryEdge = null;
    this.soundingFeed?.setState({
      edges: this.pendingSetup?.edgeTargets?.length
        ? this.pendingSetup.edgeTargets
        : defaultSoundingFeed().edges,
      synopticModel: this.boundaries.synopticModel,
    });
    this.refreshSoundingFeedStatus();
    this.closeSoundingDrawer();
    this.creator.resize();
    this.renderer.resize();
    this.syncSessionControls();

    this.showSolverClouds();
    this.lastTs = performance.now();
    this.stopLoop();
    this.loop(this.lastTs);

    this.syncLayers();
    if (this.sessionMode === "batching" && this.pendingSetup) {
      void this.beginBatch(this.pendingSetup);
    }

    // Restore view state from a loaded save file (must run after renderer is ready).
    if (this.pendingLoadSave) {
      this.applyPendingLoad();
    }
  }

  private async beginBatch(values: SetupValues): Promise<void> {
    if (!this.solver) return;
    this.batchCancel = false;
    this.batchFailed = false;
    this.sessionMode = "batching";
    this.syncSessionControls();

    const status = this.simScreen.querySelector(
      "#batch-status",
    ) as HTMLElement | null;
    const bar = this.simScreen.querySelector(
      "#batch-progress-bar",
    ) as HTMLElement | null;
    const meta = this.simScreen.querySelector(
      "#batch-progress-meta",
    ) as HTMLElement | null;

    const cancel = this.simScreen.querySelector("#btn-batch-cancel") as HTMLElement;
    cancel.textContent = "Cancel";
    const fail = () => {
      this.batchFailed = true;
      if (status) status.textContent = "The recording stopped with an error.";
      if (meta) meta.textContent = "Try again, or use fewer cells.";
      cancel.textContent = "Back to setup";
    };

    const live = this.ensureLive();
    const waitReady = async () => {
      const start = performance.now();
      while (!live.ready && !live.failed && !this.batchCancel) {
        if (performance.now() - start > 90000) break;
        await new Promise((r) => setTimeout(r, 40));
      }
    };
    await waitReady();
    if (this.batchCancel || live.failed || !live.ready) {
      if (this.batchCancel) this.returnToMenu();
      else fail();
      return;
    }

    if (this.worldOn) {
      if (status) status.textContent = "Running the synoptic model ahead of the storm…";
      await Promise.race([
        this.model.reachAndWait(values.durationSec + 900, this.worldArea(), this.stormSun()),
        new Promise<void>((done) => {
          const look = window.setInterval(() => {
            if (!this.batchCancel && this.worldOn) return;
            window.clearInterval(look);
            done();
          }, 200);
        }),
      ]);
      if (this.batchCancel) {
        this.returnToMenu();
        return;
      }
    }

    let watch = 0;
    try {
      const store = await new Promise<FrameStore>((resolve, reject) => {
        live.onBatchProgress = (p) => {
          if (this.batchCancel) live.cancelBatch();
          if (status) status.textContent = p.message;
          if (bar) bar.style.width = `${(p.frac * 100).toFixed(1)}%`;
          if (meta) {
            meta.textContent = `${p.frames} frames · t=${p.t.toFixed(0)}s`;
          }
        };
        live.onBatchDone = (done) => resolve(done);
        live.onBatchCancelled = () => reject(new Error("Batch cancelled"));
        const started = live.batch({
          durationSec: values.durationSec,
          outputIntervalSec: values.outputIntervalSec,
        });
        if (!started) reject(new Error("Batch worker busy"));
        // A solver that breaks down reports that, and nothing more about the recording.
        watch = window.setInterval(() => live.failed && reject(new Error(live.failed)), 500);
      }).finally(() => window.clearInterval(watch));
      if (this.batchCancel) {
        this.returnToMenu();
        return;
      }
      this.enterPlayback(store);
    } catch {
      if (this.batchCancel) {
        this.returnToMenu();
        return;
      }
      fail();
    }
  }

  /** Show how strongly the upper cloud is being cleared (clearing.ts). */
  private syncClearing(): void {
    const share = clearing();
    (this.simScreen.querySelector("#rng-clearing") as HTMLInputElement).value = String(share);
    this.simScreen.querySelector("#clearing-val")!.textContent = share
      ? `half gone in ${halfGoneIn(share)}`
      : "off";
  }

  /** Push the live advanced slider/toggle stores into renderer (physics reads the store). */
  private applyAdvancedSettings(): void {
    const s = getAdvanced();
    const t = getToggles();
    this.renderer?.applyAdvanced(s, t);
    this.live?.stormSettings();
    if (!t.enableTornadoes) this.renderer?.setTornadoes([]);
    this.syncLayers();
    if (this.solver) this.solver.vorticityStrength = s.vorticityBoost;
  }

  // -- Save / Load -------------------------------------------------------------

  /** Collect current state and trigger a .sfz download. */
  private saveToDisk(): void {
    if (!this.solver || !this.pendingSetup) return;

    const tune = this.renderer?.cloudTune() ?? {
      gain: 1,
      sigmaLiquid: 0.011,
      sigmaRain: 0.0024,
      erosionLiquid: 1.0,
      erosionIce: 0.5,
      lodDistance: 28000,
    };

    const lookPreset =
      (this.simScreen.querySelector("#cloud-look") as HTMLSelectElement | null)
        ?.value ?? "";

    const simSpeed = asSimSpeed(this.simSpeed);

    // Build a complete SetupValues snapshot from current live state so that
    // the restored run starts with exactly the same sounding and synoptic.
    const feed = this.soundingFeed?.getState() ?? defaultSoundingFeed();
    const setup: typeof this.pendingSetup = {
      ...this.pendingSetup,
      sounding: this.sounding.map((l) => ({ ...l })),
      edgeTargets: feed.edges,
      synopticModelFeed: feed.synopticModel,
      boundaries: cloneBoundarySoundings(this.boundaries),
      synoptic: JSON.parse(JSON.stringify(this.synoptic)),
      // The sounding is the one the run began with, so the weather goes back to that hour as well.
      world: {
        on: this.worldOn,
        seed: this.model.setup?.seed ?? 1,
        hours: Math.floor(this.model.startHours * 1e4) / 1e4,
        ...this.worldPlace,
        air: false,
        calm: this.model.setup?.calm === true,
        script: this.model.startScript,
        km: this.model.setup?.km,
        domain: this.model.setup?.domain,
        suns: this.model.startSuns,
        from: this.model.setup?.from,
      },
      followStorm: this.followStorm,
      singleCell: this.singleCell,
      clearing: clearing(),
      // Radiation fields at save time (lat, month, startHour captured from solver)
      latitudeDeg: this.solver.radiation.latitudeDeg,
      month: this.solver.radiation.month,
      startHour: this.solver.radiation.solarHour,
      dayLengthH: 24 / this.solver.radiation.diurnalSpeed,
    };

    const save: StormforgeSave = {
      version: 1,
      created: new Date().toISOString(),
      name: this.runName,
      setup,
      simTime: this.solver.time,
      solarHour: this.solver.radiation.solarHour,
      view: {
        showClouds: this.showClouds,
        showRadar3d: this.showRadar3d,
        showRadar2d: this.showRadar2d,
        showSurfaceWinds: this.showSurfaceWinds,
        showDroplets: this.showDroplets,
        showDamage: this.showDamage,
        repairs: this.repairs,
        showSwath: this.showSwath,
        showColdPool: this.showColdPool,
        showTornadoes: getToggles().enableTornadoes,
        fieldMode: this.fieldMode,
        mapProduct: this.mapProduct,
        simSpeed,
        cloudLookPreset: lookPreset,
        cloudTune: { ...tune },
        lightningFreq: this.lightningFreq,
        clockPaused: this.clockPaused,
        advanced: { ...getAdvanced() },
        advancedToggles: { ...getToggles() },
      },
    };

    downloadSave(save);
  }

  /** Parse a .sfz JSON string and restart the simulation from it. */
  private loadFromText(text: string): void {
    let save: StormforgeSave;
    try {
      save = parseSave(text);
    } catch (err) {
      alert(`Could not load save file:\n${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    // Store the view preferences — applied after mountSimView() finishes.
    this.pendingLoadSave = save;

    // Start a fresh run with the saved setup. startRun() will call mountSimView()
    // which calls applyPendingLoad() at the end.
    void this.startRun(save.setup, true);
  }

  /**
   * Apply the view and solar-time state from a loaded save file.
   * Called once mountSimView() has finished and the renderer/solver are live.
   */
  private applyPendingLoad(): void {
    const save = this.pendingLoadSave;
    if (!save) return;
    this.pendingLoadSave = null;

    const v = save.view;

    // -- Solar time ------------------------------------------------------------
    if (this.solver) {
      this.solver.setSolarHour(save.solarHour);
      this.live?.radiation({ solarHour: save.solarHour });
      this.syncSunUi(true);
    }

    // -- Sim speed -------------------------------------------------------------
    this.simSpeed = asSimSpeed(v.simSpeed);
    const speedEl = this.simScreen.querySelector("#sim-speed") as HTMLSelectElement | null;
    if (speedEl) speedEl.value = String(this.simSpeed);

    // -- Display toggles -------------------------------------------------------
    this.showClouds = v.showClouds;
    this.showRadar3d = v.showRadar3d;
    this.showRadar2d = v.showRadar2d;
    this.showSurfaceWinds = v.showSurfaceWinds;
    this.showDroplets = v.showDroplets !== false;
    this.showDamage = v.showDamage === true;
    this.damageChosen = true;
    this.repairs = asPace(v.repairs);
    this.showSwath = v.showSwath === true;
    this.showColdPool = v.showColdPool === true;
    this.fieldMode = v.fieldMode && v.fieldMode in FIELD_INFO ? v.fieldMode : "off";
    this.mapProduct = v.mapProduct;
    this.syncLayers();
    if (this.showRadar2d) this.radar2d?.setProduct(v.mapProduct);

    // -- Cloud look preset -----------------------------------------------------
    const lookEl = this.simScreen.querySelector("#cloud-look") as HTMLSelectElement | null;
    if (lookEl) {
      lookEl.value = v.cloudLookPreset;
      this.renderer?.setCloudLook(v.cloudLookPreset);
    }

    // -- Cloud tune sliders ----------------------------------------------------
    const ct = v.cloudTune;
    this.renderer?.setCloudTune(ct);

    const setSlider = (id: string, val: number, decimals: number) => {
      const input = this.simScreen.querySelector(id) as HTMLInputElement | null;
      const span = this.simScreen.querySelector(`${id}-val`) as HTMLElement | null;
      if (input) input.value = String(val);
      if (span) span.textContent = val.toFixed(decimals);
    };
    setSlider("#cloud-gain", ct.gain, 2);
    setSlider("#cloud-sigma", ct.sigmaLiquid, 4);
    setSlider("#cloud-sigma-rain", ct.sigmaRain, 4);
    setSlider("#cloud-erosion", ct.erosionLiquid, 2);
    setSlider("#cloud-erosion-ice", ct.erosionIce, 2);
    {
      const dist = ct.lodDistance ?? getAdvanced().lodDistance;
      const input = this.simScreen.querySelector("#cloud-distance") as HTMLInputElement | null;
      const span = this.simScreen.querySelector("#cloud-distance-val") as HTMLElement | null;
      if (input) input.value = String(dist);
      if (span) span.textContent = `${Math.round(dist / 1000)} km`;
      this.renderer?.setCloudTune({ lodDistance: dist });
    }
    {
      const green = ct.greenHue ?? 0;
      const input = this.simScreen.querySelector("#cloud-green-hue") as HTMLInputElement | null;
      const span = this.simScreen.querySelector("#cloud-green-hue-val") as HTMLElement | null;
      if (input) input.value = String(green);
      if (span) span.textContent = `${Math.round(green * 100)}%`;
      this.renderer?.setCloudTune({ greenHue: green });
    }
    const lf = v.lightningFreq ?? 1;
    this.lightningFreq = lf;
    const lfEl = this.simScreen.querySelector("#lightning-freq") as HTMLInputElement | null;
    if (lfEl) lfEl.value = String(lf);
    const lfVal = this.simScreen.querySelector("#lightning-freq-val") as HTMLElement | null;
    if (lfVal) lfVal.textContent = Math.round(lf * 100) + "%";

    // -- Advanced settings -----------------------------------------------------
    if (v.advanced) replaceAdvanced(v.advanced as AdvancedValues);
    if (v.advancedToggles) replaceToggles(v.advancedToggles as AdvancedToggles);
    // In older saves this only hid them. Off now means there are none.
    if (v.showTornadoes === false) setToggles({ enableTornadoes: false });
    if (v.advanced || v.advancedToggles || v.showTornadoes === false) {
      this.advancedSync?.syncFromStore();
      this.applyAdvancedSettings();
    }

    // -- Clock pause -----------------------------------------------------------
    this.setClockPaused(v.clockPaused);
  }

  private enterSetup(): void {
    this.home.hide();
    this.setup.show();
  }

  /**
   * Gets the slow, always-the-same work of a start out of the way while the menus are open: the
   * graphics driver builds the cloud shaders and the physics programs in the background.
   */
  private warmUp(): void {
    const run = async () => {
      if (this.spareView || this.renderer) return;
      // First the physics gets hold of the graphics card: next to the cloud shaders being built that took seconds,
      // with nothing drawn meanwhile.
      await this.ensureLive().warm(2000);
      if (this.spareView || this.renderer) return;
      try {
        this.spareView = new CloudRainRenderer();
      } catch {
        // No 3D graphics right now: starting a run reports it.
      }
    };
    if ("requestIdleCallback" in window) window.requestIdleCallback(() => void run(), { timeout: 1500 });
    else setTimeout(() => void run(), 300);
  }

  private setLeaveConfirm(open: boolean): void {
    const el = this.simScreen.querySelector("#leave-sim-confirm");
    el?.classList.toggle("hidden", !open);
  }

  private leaveSim(): void {
    if (this.sessionMode === "batching" && !this.batchFailed) {
      // Let beginBatch observe cancel and tear down safely
      this.batchCancel = true;
      const status = this.simScreen.querySelector(
        "#batch-status",
      ) as HTMLElement | null;
      if (status) status.textContent = "Cancelling…";
      return;
    }
    this.returnToMenu();
  }

  private returnToMenu(): void {
    this.setLeaveConfirm(false);
    this.setKeysHelp(false);
    this.setPanelsHidden(false);
    this.setToolsOpen(false);
    if (!this.simScreen.querySelector("#teleport-panel")!.classList.contains("hidden")) {
      (this.simScreen.querySelector("#btn-teleport") as HTMLElement).click();
    }
    window.clearTimeout(this.frontsApplyTimer);
    this.frontsApplyTimer = 0;
    document.title = HOME_TITLE;
    this.stopLoop();
    this.frameStore = null;
    this.sessionMode = "live";
    this.pendingSetup = null;
    this.pendingLoadSave = null;
    this.flashes.setCandidates([]);
    this.batchCancel = false;
    this.batchFailed = false;
    this.renderer?.dispose();
    this.renderer = null;
    this.radar2d?.dispose();
    this.radar2d = null;
    this.creator?.dispose();
    this.creator = null;
    this.frontEditor?.root.remove();
    this.frontEditor = null;
    this.setWorldOpen(false);
    this.worldPanel?.dispose();
    this.worldPanel = null;
    this.worldAsk++;
    this.worldOn = false;
    this.model.release();
    this.solver = null;
    this.syncSessionControls();
    this.simScreen.classList.remove("active");
    this.home.hide();
    this.setup.show();
    this.warmUp();
  }

  private enterPlayback(store: FrameStore): void {
    this.frameStore = store;
    this.sessionMode = "playback";
    this.syncLayers();
    this.playbackIndex = 0;
    this.playbackAccumMs = 0;
    this.playbackSpeed = Number(
      (this.simScreen.querySelector("#playback-speed") as HTMLSelectElement)
        ?.value || 1,
    );
    const scrub = this.simScreen.querySelector(
      "#playback-scrub",
    ) as HTMLInputElement;
    scrub.max = String(Math.max(0, store.length - 1));
    scrub.value = "0";
    this.setPlaybackPlaying(true);
    this.syncSessionControls();
    this.showPlaybackFrame(0);
  }

  private showPlaybackFrame(index: number): void {
    if (!this.frameStore || !this.renderer) return;
    const n = this.frameStore.length;
    if (n < 1) return;
    const i = Math.max(0, Math.min(n - 1, index));
    this.playbackIndex = i;
    const frame = this.frameStore.get(i);
    if (!frame) return;

    const scrub = this.simScreen.querySelector(
      "#playback-scrub",
    ) as HTMLInputElement | null;
    if (scrub) scrub.value = String(i);
    const meta = this.simScreen.querySelector(
      "#playback-meta",
    ) as HTMLElement | null;
    if (meta) {
      meta.textContent = `frame ${i + 1}/${n} · t=${frame.t.toFixed(0)}s`;
    }

    if (this.solver) {
      this.solver.setSolarHour(frame.solarHour);
    }

    if (this.showRadar2d && this.radar2d) {
      this.radar2d.setProduct("refl");
      this.mapProduct = "refl";
      this.radar2d.update(
        (out) => {
          out.set(frame.radar);
        },
        frame.t,
        frame.solarHour,
      );
    } else {
      this.renderer.setVolumeVisible(this.showClouds);
      this.renderer.setDropletsVisible(this.showDroplets);
      this.renderer.setRadarVisible(this.showRadar3d);
      if (this.showClouds) {
        this.renderer.updatePrecipLoad(frame.load ?? null);
        this.renderer.updateVolume(
          (out) => {
            if (out.length === frame.volume.length) {
          out.set(frame.volume);
            } else if (this.solver) {
              const g = this.solver.grid;
              copyFullVolumeToDisplay(frame.volume, g.nx, g.ny, g.nz, out, g.lv);
            }
          },
          1,
          1,
          true,
        );
      }
      if (this.showRadar3d) {
        this.radarOnGround(frame.radar, this.radar2d?.mapDomain() === "nest");
      }
      this.renderer.setSimTime(frame.t);
      this.renderer.render();
    }

    this.updateStatsLine(true, frame.t);
    this.syncSunUi(true);
  }

  /**
   * Live 2D products refresh once per outputIntervalSec of simulation time, or
   * sooner when a storm would jump across the map in between.
   */
  private mapRefreshDue(product: MapProductId): boolean {
    if (!this.solver) return false;
    return (
      this.outputBucket(this.solver.time) !== this.mapBucket ||
      product !== this.mapPackedProduct
    );
  }

  /** Which output interval a simulation time falls in. */
  private outputBucket(time: number): number {
    const g = this.solver?.grid;
    const most = g ? pictureInterval(g.xExtent, g.yExtent) * 0.5 : Infinity;
    return Math.floor(time / Math.max(0.5, Math.min(this.outputIntervalSec, most)));
  }

  private markMapPacked(product: MapProductId): void {
    this.mapBucket = this.outputBucket(this.solver?.time ?? 0);
    this.mapPackedProduct = product;
  }

  private updateStatsLine(fromPlayback: boolean, tOverride?: number): void {
    if (!this.solver) return;
    const g = this.solver.grid;
    const st = this.liveCloud ?? this.solver.cloudRainStats();
    const midK = Math.floor(g.nz * 0.25);
    const windSpd = Math.hypot(
      this.solver.fields.u0[midK],
      this.solver.fields.v0[midK],
    );
    const sun = this.solver.getSolarStatus();
    // Domain-mean surface ? anomaly vs sounding (radiation signal)
    let dThSfc = this.liveDth ?? 0;
    if (this.liveDth == null) {
    let dThSum = 0;
    let dThN = 0;
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const id = g.idx(i, j, 0);
          dThSum += this.solver.fields.theta[id] - this.solver.fields.theta0[0];
        dThN++;
      }
    }
      dThSfc = dThN ? dThSum / dThN : 0;
    }
    const dT =
      (dThSfc >= 0 ? "+" : "") + `${dThSfc.toFixed(1)}K`;
    const sunBit = sun.isDay
      ? `sun ${sun.sunFrac.toFixed(2)} dTs=${dT}`
      : `IR dTs=${dT}`;
    const xKm = (g.xExtent / 1000).toFixed(0);
    const yKm = (g.yExtent / 1000).toFixed(0);
    const zKm = (g.zTop / 1000).toFixed(1);
    const viewBit = (
      this.showRadar2d
        ? [`map:${this.mapProduct}`]
        : [
            this.showClouds ? "clouds" : null,
            this.showRadar3d ? "radar3d" : null,
            this.showDroplets ? "droplets" : null,
          ]
    )
      .concat(this.showSurfaceWinds ? ["winds"] : [])
      .filter(Boolean)
      .join("+") || "—";
    const t = tOverride ?? this.solver.time;
    const modeBit =
      this.sessionMode === "playback"
        ? " · REVIEW"
        : this.sessionMode === "batching"
          ? " · BATCH"
          : "";
    this.statsEl.textContent =
      `${this.runName} · ${g.nx}x${g.ny}x${g.nz} (${xKm}x${yKm}x${zKm}km) · t=${t.toFixed(0)}s · ` +
      `${viewBit} · ${sunBit} · wind=${windSpd.toFixed(1)}m/s · qc=${st.cloudMax.toExponential(2)} qr=${st.rainMax.toExponential(2)}` +
      (this.sessionMode === "live" && this.paused ? " · PAUSED" : "") +
      (this.sessionMode === "playback" && !this.playbackPlaying
        ? " · PAUSED"
        : "") +
      (this.clockPaused ? " · CLOCK" : "") +
      modeBit;
    void fromPlayback;
  }

  private ensureLive(): LiveBridge {
    if (!this.live) {
      this.live = new LiveBridge();
      this.live.onDead = () => this.reloadOldPage();
      this.live.onState = (state) => this.consumeLive(state);
      this.live.onLightning = (strikes) => this.queueStrikes(strikes, 0.04);
      this.live.onLightningMap = (candidates) => {
        this.flashes.setCandidates(candidates);
      };
      this.live.onSolverKind = (kind, volumeCaps) => {
        this.setSolverBadge(kind);
        this.refreshRunNotice();
        if (!volumeCaps || !this.solver || !this.renderer) return;
        const prev = getVolumeDisplayCaps();
        const same =
          prev.nx === volumeCaps.nx &&
          prev.ny === volumeCaps.ny &&
          prev.nz === volumeCaps.nz;
        setVolumeDisplayCaps(volumeCaps);
        // Only rebuild cloud textures when the display stride actually changes.
        if (!same) {
          this.renderer.setGrid(this.solver.displayGrid);
          this.syncLand();
        }
      };
    }
    return this.live;
  }

  /** Wall-second backlog allowed for the current sim-time rate. */
  private simSpeedDebtCap(): number {
    const rate = Math.max(1, this.simSpeed);
    // Keep at least ~150ms so realtime dispatches are large enough to
    // amortize a GPU/CPU step without running faster than the selected rate.
    return Math.min(
      0.35,
      Math.max(0.15, 0.05 + 0.3 * Math.min(1, (rate - 1) / 39)),
    );
  }

  /**
   * An old page out of the browser's cache asks for a physics script that the last update removed. Seen right after
   * the page opens, before anything is set up, a reload gets the new version. Once only for each version.
   */
  private reloadOldPage(): void {
    if (this.solver || performance.now() > 15000) return;
    try {
      if (sessionStorage.getItem("stormforge-reloaded") === import.meta.url) return;
      sessionStorage.setItem("stormforge-reloaded", import.meta.url);
    } catch {
      return; // Without a note of it, this could go round for ever.
    }
    location.reload();
  }

  private runNoticeClosed = "";

  /** Says so when the run had to leave the graphics card, or cannot run at all. */
  private refreshRunNotice(): void {
    const box = this.simScreen.querySelector("#run-notice") as HTMLElement;
    const text = this.live?.failed && this.liveRetry >= 2
      ? "The simulation could not start. Reload the page (Ctrl+F5) to get the newest version, then start the run again."
      : this.live?.cardFailed
        ? "The graphics card stopped working for the physics, so this run is on the processor and may be slower. Reload the page to try the graphics card again."
        : "";
    box.hidden = !text || text === this.runNoticeClosed;
    box.querySelector("span")!.textContent = text;
  }

  private setSolverBadge(kind: "cpu" | "gpu"): void {
    const el = this.simScreen.querySelector("#solver-badge") as HTMLElement | null;
    if (!el) return;
    if (kind === "gpu") {
      el.textContent = "WebGPU";
      el.title = "Live physics on WebGPU (storm-scale)";
      el.dataset.kind = "gpu";
    } else {
      el.textContent = "CPU (fallback)";
      el.title =
        "Live physics on CPU: hydrostatic, or no WebGPU";
      el.dataset.kind = "cpu";
    }
  }

  private placeStrike(hit: LightningStrike): void {
    if (!this.solver || !this.renderer) return;
    const g = this.liveStrikeGrid ?? this.solver.grid;
    const world = (i: number, j: number, k: number) => ({
      x: ((i + 0.5) / g.nx - 0.5) * g.xExtent,
      z: -((j + 0.5) / g.ny - 0.5) * g.yExtent,
      y: -g.zTop / 2 + g.lv.heightAt(k),
    });
    const start = world(hit.i, hit.j, hit.k);
    const end = world(hit.endI, hit.endJ, hit.endK);
    this.renderer.addLightning({
      i: hit.i,
      j: hit.j,
      kind: hit.kind,
      inside: hit.inside,
      chain: hit.chain,
      // Flashes from the solver itself do not know their storm.
      strength: hit.power ?? drawStrength(this.flashes.powerNear(hit.i, hit.j) ?? 0.8, hit.kind),
      strokes: hit.strokes,
      flicker: hit.flicker,
      polarity: hit.polarity,
      x: start.x,
      y: start.y,
      z: start.z,
      endX: end.x,
      endY: end.y,
      endZ: end.z,
    });
  }

  private consumeLive(st: LiveState): void {
    if (!this.solver || !this.renderer) return;
    // Sim time and the sun are shown with the cloud picture they belong to.
    // A step-only message can be several sim-seconds ahead of the volume the
    // renderer still shows, so the clock waits for a frame that carries one.
    const pictureExpected = !this.showRadar2d;
    const rewound = st.time < this.solver.time;
    if (!pictureExpected || !!st.volume || rewound || !this.liveVolumeSeen) {
      this.solver.time = st.time;
      this.solver.setSolarHour(st.solarHour);
    }
    this.renderer.setGroundFrameOffset(st.frameEast ?? 0, st.frameNorth ?? 0);
    if (this.worldOn && this.sessionMode === "live") {
      const area = this.worldArea(st.frameEast, st.frameNorth);
      const target = st.time + this.worldLead();
      if (target > this.worldReach + 120) {
        this.worldReach = target;
        this.model.reach(target, area, this.stormSun());
      }
      this.worldPanel?.moveTo(area.lon, area.lat, st.solarHour);
    }
    const parent = this.solver.grid;
    this.liveStrikeGrid = st.nest
      ? {
          nx: st.nest.nx,
          ny: st.nest.ny,
          xExtent: st.nest.xExtent,
          yExtent: st.nest.yExtent,
          zTop: parent.zTop,
          lv: parent.lv,
        }
      : parent;
    if (st.nest) {
      const parent = this.solver.grid;
      this.radar2d?.setDomains(
        {
          nx: parent.nx,
          ny: parent.ny,
          xExtent: parent.xExtent,
          yExtent: parent.yExtent,
        },
        {
          nx: st.nest.nx,
          ny: st.nest.ny,
          xExtent: st.nest.xExtent,
          yExtent: st.nest.yExtent,
          x0: st.nest.x0,
          y0: st.nest.y0,
          x1: st.nest.x1,
          y1: st.nest.y1,
        },
      );
      // Volume pack uses the nest child grid ? keep the renderer on that size.
      const nestKey = `${st.nest.nx}x${st.nest.ny}x${st.nest.xExtent | 0}x${st.nest.yExtent | 0}`;
      if (nestKey !== this.liveNestGridKey) {
        const shown = gridFromExtentAndResolution(
          st.nest.nx,
          st.nest.ny,
          parent.nz,
          parent.zTop,
          st.nest.xExtent,
          st.nest.yExtent,
          false,
          parent.lv.plan,
        );
        this.renderer.setGrid(shown);
        this.renderer.resize();
        this.liveNestGridKey = nestKey;
        this.landPart = null;
      }
      const part = this.landPart;
      if (!part || Math.abs(part.x0 - st.nest.x0) + Math.abs(part.y0 - st.nest.y0) > 1e-4) {
        this.syncLand({ x0: st.nest.x0, y0: st.nest.y0, x1: st.nest.x1, y1: st.nest.y1, refinement: 2 });
      }
    }
    this.liveDth = st.dThSfc;
    this.liveCloud = {
      cloudMax: st.cloudMax,
      rainMax: st.rainMax,
      cloudMass: st.cloudMass,
    };
    if (st.ground) this.renderer.updateGroundCover(st.ground, st.hailEast, st.hailNorth);
    if (st.volume && !this.showRadar2d) {
      this.liveVolumeSeen = true;
      const vol = st.volume;
      const g = this.solver.grid;
      this.renderer.updateVolume(
        this.renderer.packFits(vol) ? vol : (out) => copyFullVolumeToDisplay(vol, g.nx, g.ny, g.nz, out, g.lv),
        st.cloudMax,
        st.rainMax,
        false,
        st.air,
        st.rainWrap && this.solver
          ? {
              patches: st.rainWrap,
              west: st.nest ? Math.min(st.nest.x0, st.nest.x1) * this.solver.grid.xExtent : 0,
              south: st.nest ? Math.min(st.nest.y0, st.nest.y1) * this.solver.grid.yExtent : 0,
            }
          : null,
      );
    }
    // The maps keep their pictures and replays up to date while they are closed.
    const bucket = this.outputBucket(st.time);
    if (st.map && st.mapId) this.radar2d?.acceptMap(st.mapId, st.map, bucket, st.time, st.solarHour, st.mapWinds);
    if (st.closedMap) {
      const { id, rgba, winds } = st.closedMap;
      this.radar2d?.acceptMap(id, rgba, bucket, st.time, st.solarHour, winds);
      // One a second, or fewer on large grids: never more than 2% of the worker's time.
      this.closedMapDue = performance.now() + Math.max(1000, st.closedMap.ms * 50);
    }
    if (st.map && st.mapId === "refl" && this.showRadar3d) {
      this.radarOnGround(st.map, !!st.nest && this.radar2d?.mapDomain() === "nest");
      this.markMapPacked("refl");
    }
    if (st.winds) {
      this.radar2d?.updateWinds(st.winds);
      if (!this.showRadar2d) this.renderer.updateWinds(st.winds);
    }
    if (st.probe && this.showRadar2d && this.radar2d) {
      this.radar2d.setProbe(st.probe);
    }
    if (st.section && this.showRadar2d && this.radar2d) {
      this.radar2d.setSection(st.section);
    }
    if (st.fronts) {
      // The fronts travel in the simulation: follow them on the map.
      this.simFronts = st.fronts;
      this.radar2d?.setFronts(st.fronts);
      if (!this.showRadar2d) this.renderer.updateFronts(st.fronts);
    }
    if (st.swath) this.renderer.updateSwath(st.swath);
    if (st.coldPool) this.renderer.updateColdPool(st.coldPool);
    if (st.field && st.fieldMode && st.fieldMode !== "off") {
      const bytes = st.field;
      this.renderer.updateField((out) => {
        if (out.length === bytes.length) out.set(bytes);
      });
    }
    if (st.here) this.air = st.here;
    if (st.hail) this.renderer.updateHailSize(st.hail);
    if (st.load) this.renderer.updatePrecipLoad(st.load);
    if (st.marks) this.renderer.updateStormMarks(st.marks);
    this.showTornadoReport(st.tornadoes, st);
    this.syncSunUi(true);
    this.updateStatsLine(false);
    this.feedLive();
  }

  /** Lay the reflectivity map under the storm. It covers the whole map, or the nest when that is what the maps show. */
  private radarOnGround(bytes: Uint8Array, ofNest: boolean): void {
    if (!this.solver || !this.renderer) return;
    const { nx, ny } = ofNest && this.liveStrikeGrid ? this.liveStrikeGrid : this.solver.grid;
    this.renderer.updateRadar(bytes, nx, ny, ofNest ? null : this.landPart);
  }

  private showTornadoReport(report: TornadoReport, st: LiveState): void {
    if (!this.solver || !this.renderer) return;
    // A report can still be on its way when they are switched off.
    if (!getToggles().enableTornadoes) {
      report = { active: [], tracks: report.tracks.map((k) => ({ ...k, onGround: false })) };
    }
    const { xExtent, yExtent } = this.solver.grid;
    const n = st.nest;
    this.renderer.setTornadoes(
      report.active,
      n ? Math.min(n.x0, n.x1) * xExtent : 0,
      n ? Math.min(n.y0, n.y1) * yExtent : 0,
    );
    this.renderer.setTornadoPaths(
      report.tracks,
      st.frameEast + (n ? Math.min(n.x0, n.x1) * xExtent : 0),
      st.frameNorth + (n ? Math.min(n.y0, n.y1) * yExtent : 0),
    );
    this.listTornadoes(report, st);
    const sunRate = this.solver.radiation.diurnalSpeed;
    // Paths are fixed to the ground, and the map can travel over it.
    this.radar2d?.setTornadoes({
      tracks: report.tracks
        .filter((track) => track.points.length > 0)
        .map((track) => ({
          spin: track.spin,
          onGround: track.onGround,
          from: clockAt(st, track.points[0].t, sunRate),
          to: clockAt(st, track.points[track.points.length - 1].t, sunRate),
          points: track.points.map((p) => ({
            t: p.t,
            x: (p.x - st.frameEast) / xExtent,
            y: (p.y - st.frameNorth) / yExtent,
            ef: efClass(p.wind),
            w: p.width / xExtent,
          })),
        })),
      now: report.active.map((s) => ({
        x: s.x / xExtent,
        y: s.y / yExtent,
        ef: efClass(s.wind),
        onGround: s.onGround,
        spin: s.spin,
      })),
      radar: report.active.map((s) => {
        // The velocity map is measured about 1.5 km up, and tornadoes lean.
        const lean = Math.min(1, 1500 / Math.max(300, s.base));
        return {
          x: (s.x + (s.topX - s.x) * lean) / xExtent,
          y: (s.y + (s.topY - s.y) * lean) / yExtent,
          wind: s.wind,
          core: s.core,
          spin: s.spin,
          width: s.onGround ? s.width : 0,
        };
      }),
    });
  }

  /** The storm's tornadoes so far, newest first, in the Tornadoes menu. */
  private listTornadoes(report: TornadoReport, st: LiveState): void {
    const list = this.simScreen.querySelector("#tornado-log");
    if (!list) return;
    const sunRate = this.solver?.radiation.diurnalSpeed ?? 1;
    const rows = [...report.tracks].reverse().filter((r) => r.points.length > 0).map((r) => {
      const from = r.points[0].t;
      const to = r.onGround ? st.time : r.points[r.points.length - 1].t;
      const wide = Math.round(r.maxWidth / 10) * 10;
      return [
        `EF${Math.max(0, efClass(r.peakWind))} · ${clockAt(st, from, sunRate)} · ${r.onGround ? "on the ground now" : `${Math.max(1, Math.round((to - from) / 60))} min`}`,
        `${(r.length / 1000).toFixed(1)} km long, ${wide} m wide, ${r.peakWind.toFixed(0)} m/s, ${r.spin > 0 ? "anticlockwise" : "clockwise"}`,
      ];
    });
    const key = JSON.stringify(rows);
    if (key === this.tornadoLogKey) return;
    this.tornadoLogKey = key;
    list.replaceChildren(
      ...(rows.length ? rows : [["None so far.", ""]]).map(([head, rest]) => {
        const li = document.createElement("li");
        const b = document.createElement("b");
        b.textContent = head;
        li.append(b, rest);
        if (!rest) li.className = "tornado-log__none";
        return li;
      }),
    );
  }

  private queueStrikes(strikes: LightningStrike[], windowSec: number): void {
    if (!strikes.length) return;
    const now = performance.now();
    const span = Math.max(8, Math.min(80, windowSec * 1000));
    for (const hit of strikes) {
      if (this.lightningFreq < 1 && Math.random() >= this.lightningFreq) continue;
      this.pendingStrikes.push({ hit, at: now + Math.random() * span });
    }
  }

  private drainPendingStrikes(): void {
    if (!this.pendingStrikes.length) return;
    const now = performance.now();
    const keep: { hit: LightningStrike; at: number }[] = [];
    for (const item of this.pendingStrikes) {
      if (item.at <= now) this.placeStrike(item.hit);
      else keep.push(item);
    }
    this.pendingStrikes = keep;
  }

  private askLightningFlash(live: LiveBridge): void {
    if (this.lightningWall < 1 / 90) return;
    if (!live.flash({ wall: this.lightningWall })) return;
    this.lightningWindow = this.lightningWall;
    this.lightningWall = 0;
    this.liveLastKind = "flash";
  }

  private spawnWallLightning(wallSec: number): void {
    if (this.paused || !this.solver) return;
    const g = this.liveStrikeGrid ?? this.solver.grid;
    const tog = getToggles();
    for (const hit of this.flashes.spawn(wallSec, g.xExtent / g.nx, g.yExtent / g.ny, tog.enableIC)) {
      if (this.lightningFreq < 1 && Math.random() >= this.lightningFreq) continue;
      this.placeStrike(hit);
    }
  }

  /** frameSec: how long the last frame really took. A flash keeps its pace when frames are slow, or it would seem to freeze. */
  private syncLightning(wallSec: number, frameSec: number): void {
    if (!this.renderer) return;
    this.spawnWallLightning(wallSec);
    this.drainPendingStrikes();
    this.renderer.tickLightning(frameSec);
    this.radar2d?.setLightning(this.renderer.lightningMarks());
  }

  private stopLoop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /**
   * Gives the worker its next job: a step, or a picture of where the storm is now. Called with every
   * frame, and again as soon as the worker answers, so a slow picture does not hold up the physics.
   */
  private feedLive(): void {
    const live = this.live;
    if (!live || !this.solver || this.paused || this.sessionMode !== "live") return;
    const now = performance.now();
    // What the storm is owed since the last call; a hitch is cut short by maxDebt below.
    const wall = Math.min(0.25, Math.max(0, now - this.liveFedAt) / 1000);
    this.liveFedAt = now;
    const g = this.solver.grid;
    const cells = (g.nx | 0) * (g.ny | 0) * (g.nz | 0);
    const rate = Math.max(1e-6, this.simSpeed);
    // Speed is sim-seconds per wall-second. Short backlog at 1× keeps the
    // average near realtime; high rates may bank more catch-up.
    const maxDebt = this.simSpeedDebtCap();
    this.liveDebt = Math.min(maxDebt, this.liveDebt + wall);
    const owed = this.liveDebt * rate;
    // Constant small steps: a higher speed runs them more often, and only up to
    // what the machine can do. The solver CFL-splits inside each one.
    const interval = pictureInterval(g.xExtent, g.yExtent);
    const simDt = stepLength(rate, interval);
    const owesPicture = pictureOwed(this.liveSinceView, simDt, interval);
    // Pack the 3D volume less often as the grid grows. Physics is a
    // separate message, so a pack never stretches a step.
    const volumeMs =
      cells > 1_000_000
        ? 400
        : cells > 700_000
          ? 300
          : cells > 300_000
            ? 150
            : cells > 180_000
              ? 100
              : 50;
    const wantVolume =
      !this.showRadar2d &&
      (owesPicture || now - this.liveVolumeAsk >= volumeMs) &&
      // Asked halfway through the current fade so the next pack is already
      // waiting when it ends, instead of after the picture has stopped.
      (this.renderer?.volumeWantsNext(owesPicture) ?? true);
    const map =
      this.showRadar2d && this.radar2d
        ? this.radar2d.nextMap(this.outputBucket(this.solver.time))
        : !this.showRadar2d && this.showRadar3d && this.mapRefreshDue("refl")
          ? "refl"
          : null;
    // Closed maps get their pictures along with a view that is sent anyway.
    const closedMap =
      !this.showRadar2d && this.radar2d && now >= this.closedMapDue
        ? this.radar2d.nextMap(this.outputBucket(live.state?.time ?? this.solver.time))
        : null;
    const windsMs = cells > 180_000 ? 200 : 80;
    const windsDue =
      this.showSurfaceWinds && now - this.liveWindsAsk >= windsMs;
    const overlayOn =
      !this.showRadar2d &&
      (this.showSwath ||
        this.showColdPool ||
        this.fieldMode !== "off");
    const overlayDue = overlayOn && now - this.liveOverlayAsk >= volumeMs;
    const inspectDue =
      !!this.showRadar2d &&
      !!this.radar2d &&
      this.radar2d.inspectGeneration() !== this.inspectSentGen;
    // Rides along with the next picture.
    const here = this.airWanted(now);
    const viewDue =
      wantVolume || map !== null || windsDue || overlayDue || inspectDue;
    // Physics waits for the picture it owes, but not for one that never comes.
    const holdForPicture =
      owesPicture &&
      (map !== null ||
        (!this.showRadar2d && now - this.liveVolumeAsk < 1000));
    const physicsDue = owed >= simDt * 0.999 && !holdForPicture;
    // Prefer physics while behind the selected rate — but never block the
    // view while the worker is busy, or realtime can deadlock.
    // A solver that cannot hold the rate stays "behind" forever; without a
    // guard the picture would starve while the sim (and sun) race ahead.
    const pictureStarved =
      !this.showRadar2d &&
      now - this.liveVolumeAsk >= Math.max(500, volumeMs * 4);
    const catchingUp =
      !live.busy &&
      this.liveDebt > maxDebt * 0.6 &&
      physicsDue &&
      !pictureStarved;
    const pictureFirst =
      !this.showRadar2d &&
      !this.liveVolumeSeen &&
      this.liveLastKind !== "view";
    if (
      (pictureFirst || (viewDue && !catchingUp)) &&
      (pictureFirst || this.liveLastKind === "step" || !physicsDue)
    ) {
      // The wind arrows ask for winds; the drops and hail also take the sim's wind at the viewer,
      // riding along with each cloud pack so it costs no extra trips to the worker.
      const rainWinds =
        (this.showDroplets || this.landIsPainted()) &&
        !this.showRadar2d &&
        (wantVolume || pictureFirst) &&
        now - this.liveRainWindAsk >= 1200;
      const packWinds =
        (this.showSurfaceWinds && (windsDue || wantVolume || map !== null)) || rainWinds;
      const packOverlay = overlayDue || (wantVolume && overlayOn);
      const probe =
        this.showRadar2d && this.radar2d && (inspectDue || map !== null)
          ? this.radar2d.probeRequest()
          : null;
      const section =
        this.showRadar2d && this.radar2d && (inspectDue || map !== null)
          ? this.radar2d.sectionRequest()
          : null;
      if (
        live.view({
          wantVolume: wantVolume || pictureFirst,
          map,
          closedMap: closedMap === map ? null : closedMap,
          closedWindStride: closedMap && this.showSurfaceWinds ? this.radar2d?.windStride() : undefined,
          winds: packWinds,
          windStride: this.showRadar2d ? this.radar2d?.windStride() : undefined,
          mapWinds: this.showRadar2d && this.showSurfaceWinds,
          wantSwath: packOverlay && this.showSwath,
          wantColdPool: packOverlay && this.showColdPool,
          fieldMode:
            packOverlay && this.fieldMode !== "off" ? this.fieldMode : "off",
          mapDomain: this.radar2d?.mapDomain() ?? "parent",
          marks: wantVolume || pictureFirst ? this.renderer?.wantsMarks() : null,
          probe,
          section,
          here,
        })
      ) {
        this.liveLastKind = "view";
        if (here) this.airAsk = { at: now, xn: here.xn, yn: here.yn, agl: here.agl };
        this.heldStale = false;
        if (wantVolume || pictureFirst || map !== null) this.liveSinceView = 0;
        if (wantVolume || pictureFirst) this.liveVolumeAsk = now;
        if (rainWinds) this.liveRainWindAsk = now;
        if (packWinds && this.showSurfaceWinds) {
          this.liveWindsAsk = now;
          this.liveWindStride = this.showRadar2d ? (this.radar2d?.windStride() ?? 0) : 0;
        }
        if (packOverlay) this.liveOverlayAsk = now;
        if (inspectDue && this.radar2d) {
          this.inspectSentGen = this.radar2d.inspectGeneration();
        }
      }
    } else if (
      physicsDue &&
      live.step({
        dt: simDt,
        viewNext:
          !this.showRadar2d &&
          pictureOwed(this.liveSinceView + simDt, simDt, interval),
      })
    ) {
      this.liveDebt = Math.max(0, this.liveDebt - simDt / rate);
      this.liveSinceView += simDt;
      this.lightningWall = 0;
      this.liveLastKind = "step";
    }
  }

  /** While paused: fetch what a changed layer, a tool or a walk to another place needs. */
  private feedHeld(live: LiveBridge): void {
    if (!this.renderer || this.sessionMode !== "live") return;
    const now = performance.now();
    const layers = [this.showSwath, this.showColdPool, this.fieldMode, this.showSurfaceWinds, this.showRadar3d].join();
    const changed = this.heldStale || layers !== this.heldLayers;
    let here = this.airWanted(now);
    if (here && !changed) {
      const g = this.solver!.grid;
      const last = this.airAsk;
      const moved = Math.hypot((here.xn - last.xn) * g.xExtent, (here.yn - last.yn) * g.yExtent);
      if (this.air && moved < 5 && Math.abs(here.agl - last.agl) < 2) here = null;
    }
    if (!changed && !here) return;
    const asked = live.view({
      wantVolume: this.heldStale,
      map: changed && this.showRadar3d ? "refl" : null,
      winds: changed && this.showSurfaceWinds,
      wantSwath: changed && this.showSwath,
      wantColdPool: changed && this.showColdPool,
      fieldMode: changed ? this.fieldMode : "off",
      mapDomain: this.radar2d?.mapDomain() ?? "parent",
      here,
    });
    if (!asked) return;
    this.liveLastKind = "view";
    if (here) this.airAsk = { at: now, xn: here.xn, yn: here.yn, agl: here.agl };
    if (!changed) return;
    if (this.showSurfaceWinds) this.liveWindStride = 0;
    this.heldLayers = layers;
    this.heldStale = false;
  }

  private loop = (ts: number): void => {
    this.raf = requestAnimationFrame(this.loop);
    const dtMs = Math.min(50, ts - this.lastTs);
    this.lastTs = ts;

    if (this.sessionMode === "batching") {
      // Physics advances inside BatchRunner; keep RAF alive for UI only.
      return;
    }

    if (this.sessionMode === "playback") {
      const playing = this.playbackPlaying && !!this.frameStore && this.frameStore.length > 1;
      this.renderer?.setRainFallSpeed(playing ? 9 * getAdvanced().rainFallVisual * Math.min(40, Math.max(1, this.playbackSpeed)) : 0);
      let drawn = false;
      if (playing) {
        const frameMs = (this.outputIntervalSec * 1000) / this.playbackSpeed;
        this.playbackAccumMs += dtMs;
        while (this.playbackAccumMs >= frameMs) {
          this.playbackAccumMs -= frameMs;
          this.playbackIndex = (this.playbackIndex + 1) % this.frameStore!.length;
          drawn = true;
        }
        if (drawn) this.showPlaybackFrame(this.playbackIndex);
      }
      // Between two frames of the recording the viewer still walks and looks around.
      if (!drawn && !this.showRadar2d) this.renderer?.render();
      this.refreshPlayerHud();
      return;
    }

    const wall = Math.min(0.05, Math.max(0, dtMs) / 1000);
    // A late pack lets the clouds keep drifting, but never while paused.
    this.renderer?.setVolumeExtrapolation(!this.paused);
    // Streaks fall at the rain's own speed times the sim rate (capped so very
    // high rates do not turn them into a blur); held still while paused.
    this.renderer?.setRainFallSpeed(
      this.paused
        ? 0
        : 9 * getAdvanced().rainFallVisual * Math.min(40, Math.max(1, this.simSpeed)),
    );
    if (this.solver) {
      this.lightningWall = Math.min(0.3, this.lightningWall + wall);
    }
    if (!this.solver || this.paused) this.liveFedAt = performance.now();
    if (this.solver && !this.paused) {
      const live = this.ensureLive();
      // Only replace a worker that actually died. A slow first rebuild is still working.
      if (
        live.failed &&
        !live.busy &&
        this.livePayload &&
        this.liveRetry < 2
      ) {
        this.liveRetry++;
        live.reboot();
        live.rebuild(this.livePayload);
        if (this.followStorm) live.followStorm(true);
        this.refreshRunNotice();
      } else if (live.failed && !live.busy && this.liveRetry >= 2) {
        this.refreshRunNotice();
      }
      this.feedLive();
    } else if (
      this.paused &&
      this.showRadar2d &&
      this.radar2d &&
      this.solver &&
      !this.ensureLive().busy
    ) {
      // A map picked while paused still has to be drawn from the held state.
      const map = this.radar2d.nextMap(this.outputBucket(this.solver.time));
      const windStride = this.radar2d.windStride();
      // The barb mesh can change while paused too.
      const winds = this.showSurfaceWinds && windStride !== this.liveWindStride;
      const inspectDue =
        this.radar2d.inspectGeneration() !== this.inspectSentGen;
      const probe = inspectDue ? this.radar2d.probeRequest() : null;
      const section = inspectDue ? this.radar2d.sectionRequest() : null;
      if (
        (map || winds || probe || section) &&
        this.ensureLive().view({
          wantVolume: false,
          map,
          winds,
          windStride,
          mapWinds: this.showSurfaceWinds,
          probe,
          section,
          mapDomain: this.radar2d.mapDomain(),
        })
      ) {
        this.inspectSentGen = this.radar2d.inspectGeneration();
        if (winds) this.liveWindStride = windStride;
        this.liveLastKind = "view";
      }
    } else if (this.paused && !this.showRadar2d && this.solver && !this.ensureLive().busy) {
      this.feedHeld(this.ensureLive());
    }

    if (this.solver && this.renderer) {
      this.syncLightning(wall, Math.min(0.25, Math.max(0, dtMs) / 1000));

      if (this.showRadar2d && this.radar2d) {
        this.mapProduct = this.radar2d.getProduct();
      } else {
        this.renderer.setVolumeVisible(this.showClouds);
        this.renderer.setDropletsVisible(this.showDroplets);
        this.renderer.setRadarVisible(this.showRadar3d);
        this.renderer.setWindsVisible(this.showSurfaceWinds);
        this.renderer.setSimTime(this.solver.time);
        this.renderer.render();
      }

      this.updateStatsLine(false);
      this.syncSunUi(true);
      this.refreshPlayerHud();
      this.tools.frame(!this.showRadar2d);
    }
  };
}

/** Clock time of a storm time near the state's own, as 15:04. */
function clockAt(st: LiveState, t: number, sunRate: number): string {
  return formatSolarClock(solarHourAt(st.solarHour, t - st.time, sunRate)).slice(0, 5);
}
