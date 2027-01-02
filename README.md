# Stormforge

**3D clouds & rain sandbox** — a CM1-inspired weather sandbox driven by a custom Skew-T sounding, terrain, and drawn synoptic patterns.

**Use it on the web:** [weatherin2d.github.io/stormforge](https://weatherin2d.github.io/stormforge/)

## Requirements

- Node.js 18+
- Windows / macOS / Linux with a WebGL2 GPU

## Run (desktop, development)

```bash
npm install
npm start
```

This starts Vite and opens an **Electron** window (high-performance GPU preferred).

If Electron fails to launch after install, run `node scripts/ensure-electron.cjs` once (unpacks the cached Windows binary), then `npm start` again.

### Browser-only (dev)

```bash
npm run dev
```

Then open the URL Vite prints (usually `http://127.0.0.1:5173`).

### Tests

```bash
npm run smoke-all                  # every processor test, several at a time
npm run smoke-all -- thermo rain   # only tests with these words in their name
npm run smoke-all -- --gpu         # the graphics-card tests, in one window
```

Clone to a plain local folder, not one that OneDrive or a similar service syncs: syncing makes builds and tests several times slower. `CLAUDE.md` has more notes for working on the code.

## Product flow

1. **Home** — branded landing with **Launch**
2. **Setup** — resolution, domain, sounding, fronts, land/water, then **Start simulation**
3. **Sim** — 3D view, maps, and editors; **Main menu** returns to setup

## Ship builds

### Web (GitHub Pages)

```bash
npm run dist:web
```

Writes the static site to `dist/`. Pushes to `master` publish that build via `.github/workflows/pages.yml`.

### Desktop installers

```bash
npm run dist:desktop
```

Uses `electron-builder` after a production web build. Artifacts land in `release/`:

- Windows: NSIS installer + portable exe
- macOS: DMG (unsigned; local distribute)
- Linux: AppImage

For a faster unpackaged smoke check:

```bash
npm run dist:desktop:dir
```

Then run `release/win-unpacked/Stormforge.exe` (or the macOS/Linux equivalent).

## How to use

1. **Launch** from the home screen into setup.
2. **Setup** — set resolution **X / Y / Z**, domain **altitude**, and warm-bubble strength, click the small map where the first storm should start, then **Start**. In the simulation, **Tools** releases more (see below).
3. **Sim** — drag to look, scroll to zoom, WASD or the arrow keys to move. Press **?** for all keys.
   - **Sound** (N) is made by the program from the weather where you stand: rain on grass, leaves, roofs and puddles, wind in trees and grass, a gale's howl, hail by its size, tornadoes from a far rumble to breaking wreckage, thunder from the shape of each bolt, and with calm weather birds, crickets, cicadas, frogs, surf and town noise. A tornado near houses sets off a siren. `src/audio/beds.ts` makes the sounds, `mix.ts` chooses how loud. Nothing in the output turns itself down, so no sound cuts another off. Test: `npm run smoke-sound`.
   - The card in the bottom right corner has the temperature, dewpoint, humidity, wind and pressure where you stand (`src/sim/pointAir.ts`). Click its units to change them, or press **C** to hide it.
   - **Single cell** (in setup under the map options, or **Layers**, Storms) allows one storm at a time. The first updraft above 5 m/s has the map to itself: inside a circle round it, at least 4 km wide to each side, nothing is changed, and outside it growing drafts are slowed and mixed with the air around them, so clouds there stay small. When the storm splits, one half lives on; when it has died or left, the next may grow. It needs cells of 4 km or less and no hydrostatic balance (`src/sim/singleCell.ts`). Test: `npm run smoke-single-cell`.
   - **Clear upper clouds** (**Layers**, Sky) slowly removes the middle and high cloud over the whole map, from about 2 km above the ground up, and dries the damp air there so that it does not come back at once. At full strength half of it is gone in about 1.4 minutes of storm time, at the lowest step in over two hours. Low cloud, rain, hail and the cloud inside updrafts stay, so a storm lives on without its anvil (`src/sim/clearing.ts`). Test: `npm run smoke-clearing`.
   - Radar, wind arrows, rain swath, cold pool and the 3D field under **Layers** are drawn over the picture, clouds included (`src/render/Overlays3D.ts`).
   - On the 2D maps (**M**) a blue dot marks where you stand in the 3D view, with a beam to the side you face. The pin button above the maps hides it.
4. **Skew-T** — drag to edit **T** (orange) or **Td** (green). Choose **West / East / South / North**, then **Apply to edges**. That updates only the air feeding in through those edges; the running storm stays. The new air comes in over about half an hour of storm time on small maps and longer on large ones, not as a wall. **Reset** still rebuilds the whole domain. Turn on **Feed edges from the drawn fronts** and each edge follows the live fronts, pressure centers, marine layer, and jet.
5. **Import / Export** — CSV text (`alt_m,p_hPa,t_C,td_C,u,v`). Extra-style columns are accepted when possible.

6. **Tools** (T) — change the running weather by hand: warm bubble, cold blast, moisture, dry air, wind, spin, cloud seeding, clearing, lightning and tornado. Pick one, then click the 3D view, the small map or a 2D map.
7. **Damage** (Layers, under Ground) — off to start with, on for a run with a city. While it is on, storms harm the land; turning it off makes everything whole again.
   - Gusts strip, uproot and snap trees by the tree wind speeds of the enhanced Fujita scale, each tree a little firmer or weaker than the next. Large hail shreds leaves.
   - Tornadoes flatten grass and crops, tear off bark, leave only stubs, and from EF3 on scour the soil itself, with the looping marks of suction vortices. Trees fall the way the wind blew there.
   - Plain farmland gets woods, windbreaks and lone trees while it is on, or when the map has a city or road. Single trees are drawn up to 1.3 km away and while you are lower than 1.1 km.
   - `src/sim/damage.ts` holds the rules, `src/render/land/treeHarms.ts` the state of every tree near the viewer, and `damageAt` in `src/render/shaft/tornadoShader.ts` the ground.
   - **In cities** wind, tornadoes and hail break windows, strip and lift roofs and bring down walls, by the building limits of the enhanced Fujita scale. Houses go first, then sheds, shops and flats; towers lose glass and panels. Lamp posts and fences fall, cars roll, and debris lies about.
   - **Blackouts** come suburb by suburb: when enough lines in one are down, its windows, signs, signals and street lights go dark while the rest of the city stays lit. The land outside the suburbs is split into four sides.
   - **City repairs** sets how long it takes: about an hour of storm time, a day, realistic (power in days, buildings in months) or never. Power returns first, house by house. Debris is cleared, roofs get blue sheets, walls are framed again and trees are planted again. A later storm can break it all once more. The line at the bottom of the 3D view says where the power is out.
   - `src/town/harm.ts` holds the rules and a fine map of what hit every place and when; the shaders in `src/render/town/townShader.ts` work out from it what is broken on every building. Test: `npm run smoke-town-damage`.
8. **Cities and roads** (setup, Land and water, under Build) — neither changes the weather.
   - **City or town**: click empty land to place one, and its menu opens. Set its size, street layout, tallest tower, building style, trees, cars, street lights, sidewalks and road condition. Drag suburbs on the plan, pull their rim to resize them, and give each its own kind and height. Click a city to open its menu again, or drag it to move it.
   - **Road**: pick one of eight types from motorway to walking path, click its points, and press Enter. Curve, lanes, condition, street lights, sidewalks, median, guard rails and trees can be changed at any time under **Change**. Intersections, traffic lights, bridges and motorway ramps are made where roads meet.
   - Scroll to enlarge the map, and drag with the right mouse button to move it. Saved maps (`.sft`) and setups keep cities and roads.
   - A run with a city starts in one of its streets. Its map cannot follow the storm.
   - `src/town` turns the settings into streets (`plan.ts`), houses (`buildings.ts`) and road surfaces (`roadMesh.ts`). `src/render/town` builds them in pieces round the viewer and draws them between the land and the clouds, so rain, haze and lightning cover them too. Past about 4 km `FarTown.ts` takes over and reaches to the horizon: one box for a building, flat blocks, and roads as bands that never get thinner than a pixel, with a few drawing calls for each 2.5 km. Test: `npm run smoke-towns`.

## Dynamics

Two regimes share the same fields and maps:

- **Storm mode** (`dx` below about 4 km) — nonhydrostatic anelastic core on an Arakawa C-grid: buoyancy, flux-form MUSCL advection, density-weighted pressure projection, saturation adjustment, warm-rain + cold microphysics, Smagorinsky mixing, and Coriolis.
- **Synoptic mode** (`dx` above about 4 km, or hydrostatic forced on) — hydrostatic primitive equations with diagnosed vertical motion and a one-plume mass-flux cumulus scheme.

Drawn highs, lows, and fronts set the **initial** air mass and a geostrophic / steering wind. They are not relaxed back onto the fields every step. Nested grids always run in storm mode inside the parent.

### Fronts

A drawn front (`src/sim/fronts.ts`) is a sloping boundary between two air masses. The sounding is the warm air.

- **Shape.** Cold air lies in a wedge that gets deeper behind the line: steep at a cold front, a long ramp at a warm one, on both sides of an occluded one. An outflow is a shallow pool that spreads by its own weight, a dryline is deep dry air without a wedge. Sizes are in metres, so they do not change with the map.
- **Lift.** The cold air moves with the front and the warm air toward it. Most of the contrast is held in balance by the wind; the rest is free to weigh on the air, just enough for the speed of the front. The warm air has to climb, and the pressure solver finds how fast. Nothing sets a vertical wind.
- **Motion.** A front goes the way its symbols point: cold fronts at the set speed, occluded ones at 80 %, warm ones at 55 %, drylines at 50 %, stationary ones not at all. A front that starts at a low travels with it, and its cold front swings round it and catches up with the warm one.
- **The weather acts back.** Once a minute each line is looked up in the simulated air near the ground and steered to where the temperature (or moisture) really changes. Cold pools push it ahead, and sun, rain and mixing weaken or sharpen it. Where a cold front has passed a warm one, the map draws an occluded front.
- **Strength.** Each front has its own slider in the list beside the map, from 25 to 200 % of a typical front of its kind. It scales how much colder or drier the air is, and with that the weight of the air and the lift. "Front strength" in Settings scales all of them together.
- Tests: `npm run smoke-all -- front`, and `npm run smoke-all -- --gpu fronts` for the graphics card.

Surface fluxes, a K-profile boundary layer (coarse grids), and gray longwave cooling from liquid/ice water path run on a slow clock (~2 minutes of simulated time). The sun runs on simulated time too: **Day length** sets how many storm hours a full day takes (2 h to start with, 24 h for a true day), and on short days the graphics solver updates the ground up to four times as often. Heating, evaporation and boundary-layer mixing over land run on the sun's clock, so a short day warms the air as much as a true one; sea, wind and cloud keep to storm time, and with the clock paused so does the land.

The Earth is round for the sun: latitude and time belong to the middle of the map, and every other place gets the sun of its own true distance and direction from there (`sunAt` in `SurfaceRadiation.ts`), so on a 10,000 km map morning and evening happen side by side. Maps with wrapped edges have one sun. In synoptic mode `balanceColumns` finds the pressure at the lid that lets as much air leave a column as enters it; without it, coarse maps draw hot air down from the lid. `smoke-daylight` checks all of this.

### Synoptic model

The **Synoptic model** switch (a tab in setup, a panel in the running simulation) surrounds the run with weather that makes itself. `src/synoptic/ChannelModel.ts` solves the hydrostatic primitive equations on the sphere from 12° to 72° of one hemisphere, all the way round, with 12 layers up to about 16 km, over real coastlines. Lows, highs, fronts and the jet stream grow from the contrast between warm and cold latitudes; sea and land feed in heat and moisture, and rain and deep convection release it. It is a model of believable weather, not a forecast: each seed gives other weather, and the same seed the same.

With WebGPU the same equations run on the graphics card (`channelWgsl.ts`, `gpuChannel.ts`), by default on a 75 km grid, 384 × 88 columns. The **Resolution** slider starts at 200 km cells (`grids.ts`). Half as wide a cell takes about eight times the work and four times the memory, up to 1.1 GB for the whole hemisphere at 12.5 km, so the weather grows on coarse grids first and the finer ones take over for the last hours or days. When the graphics card has no room for a grid, the model stays on the one before. Without WebGPU the processor runs a coarser grid of 192 × 54 columns. A seed gives different weather on each grid.

While a storm runs, the weather keeps to the storm's clock: with the usual 2-hour day it moves 12 times faster than the storm itself, as the sun does. A computer that cannot keep up with that goes without its finest grids.

Below 12.5 km the slider goes on to 8, 4, 2 and 1 km. A whole hemisphere at 1 km would need well over 100 GB of graphics memory, so these cells lie in windows nested inside each other around your area, each fed along its edges by the one outside it (the 1 km window is a few hundred kilometres across, and needs WebGPU). The **Domain** list runs a continent or region with finer cells than the hemisphere around it (`domains.ts`). Nothing flows back from a window to what surrounds it.

Month and hour matter: the sea and the land have the temperature of the season, which moves on with the days, so winters have strong jets and deep lows and summers have storm energy. Land warms by day and cools at night, by the height of the sun at that latitude and less under cloud (`daySwing` in `earth.ts`). The start time of the run sets the hour over the area. Moving the slider changes the light and the low air, not where the weather is. While the weather runs, the start time follows it.

- Click the map to place the area. The run starts with the air there as its sounding, unless you draw your own. Drawn fronts, highs and lows are left out while it is on.
- While the storm runs, the model runs on with it in a worker. The area lies inside it: every 5 minutes of storm time it sends the air of the columns over the area, half a cell apart, and `src/sim/largeScale.ts` lets what has changed since the start in through the edges, with the clouds and rain there. The balanced wind follows too. Nothing is pushed into the air inside, so a front arrives at the speed of its wind.
- **Make your own weather** beside the map: draw lows, highs, tropical cyclones, fronts, dry lines, jets, upper troughs and ridges, and patches of other air; pull sliders for the whole map (temperature, precipitation, variability, storm track and more); or start from a ready-made pattern or an empty sky. `src/synoptic/shaping.ts` holds every piece and slider; `ChannelModel.shape` puts them into the air together with the wind that balances them. Until the weather runs on, every change can be undone. In a running storm changes build up slowly. Saves replay them.
- **Both ways.** The storm simulation reports its rain (`src/sim/areaRain.ts`): inside its area it takes the place of the storms the model would guess, warms the air aloft, dries the low air, and shows on the weather map.
- Areas over 2,000 km and wrapped edges run without it.

### Resolution

Two switches under **Resolution** in setup, each with settings of its own and ready-made choices from **Low end** to **Extreme**. Both are off to start with, and saves keep them.

- **Multi resolution** — layers are very thin at the ground and get thicker and thicker towards the top (`src/sim/levels.ts`, tables for the graphics card in `levelsWgsl.ts`). Set the surface layer, how high the finest part reaches, the gradient, the thickest layer, the number of layers and the pressure rounds. On painted land the finest part reaches up over the highest ground.
- **Clear air at lower resolution** — away from clouds, rain, drafts and fronts the wind transport is worked out for blocks of cells instead of every cell (`src/sim/clearAir.ts`). Heat, moisture and pressure keep every cell, so none is lost. Set the block size, the margin around clouds, what counts as cloud, draft or front, how fast old detail fades in and how often it looks for clouds. It has no effect with hydrostatic balance.

## Notes

- Defaults (~64×64×40, 12 km) target interactive CPU fluid + WebGL volume rendering.
- High grids show a performance warning on the setup screen.
- The time step is CFL-limited (Courant ~0.5) with no hard substep cap; simulated time may lag the frame on large grids instead of going unstable.
- Live storm-scale runs use WebGPU when a device can bind the packed kernels. Painted hills, water, soil and plants run there too, at the speed of flat land (`src/sim/terrain.ts`). Hydrostatic domains and machines without WebGPU stay on the CPU `FluidSolver`. Nested domains keep the parent on WebGPU and the child on CPU.
- The browser build is installable as a lightweight PWA (shell caching only).

## Project layout

- `electron/` — desktop shell
- `public/` — favicon, PWA manifest, service worker, icons
- `src/home/` — landing screen
- `src/sim/` — grid, fluid, microphysics, sounding init, synoptic, cumulus
- `src/synoptic/` — synoptic model, its worker, and the weather map
- `src/skewt/` — Skew-T editor and its preset soundings (`creator/creatorPresets.ts`). The real storm days in `creator/observedSoundings.ts` are US National Weather Service balloon data from the SARS database of [SHARPpy](https://github.com/sharppy/SHARPpy). Presets with strong shear near the ground set a wider first bubble, because a narrow one is torn apart
- `src/render/` — Three.js volume renderer
- `src/setup/` — setup screen
- `src/town/` — cities and roads
