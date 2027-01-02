# Working on Stormforge

Notes for anyone (person or agent) changing the code. `README.md` says what the app is and how it is laid out.

## Work outside synced folders

OneDrive, virus scanners and search indexers read every file that changes. In a synced folder they slow
down each build and test several times over, and `node_modules` alone is tens of thousands of files.
Clone the repository to a plain local folder (for example `C:\dev\stormforge`) and work there. Git
carries the changes; `node_modules`, `dist` and `release` never need syncing.

## Checking a change

| What | Command |
| --- | --- |
| Types (`src` only) | `npx tsc --noEmit` |
| Tests that fit the change | `npm run smoke-all -- thermo rain` (words from the script names) |
| All processor tests, several at a time | `npm run smoke-all` |
| Graphics-card tests, in one window | `npm run smoke-all -- --gpu` |

`smoke-all` bundles every test once into the temp folder, runs them side by side and prints one line per
test. Prefer it to starting `tsx scripts/...` once per test: most of that time goes into loading sources.

- Tests must not end with an unconditional `process.exit`.
- Test scripts use an empty front list, so also try a change in the app with its default setup.

## Two solvers, one physics

`FluidSolver.ts` (processor: coarse maps, no WebGPU) and `WebGPUBackend.ts` (graphics card: storm-scale maps,
flat or painted) must stay the same model. Change both together and run `smoke-webgpu-surface`.

- Hills are steps of whole layers that must not show. `src/sim/terrain.ts` holds the land table and keeps the cells
  inside a hill equal to the lowest open one, so a step is no wall. Readings near the ground use the painted height
  (`nearSurface.ts`). Run `smoke-hills`, `smoke-slope-clouds` and `smoke-webgpu-land`.
- Buoyancy and pressure make the slope winds by themselves. Do not push air up a slope on top of that.
- New kernels must honour the wrap flag (`grid.wrap`, `par.wrap`).
- Some Intel drivers mishandle an early `return` in a WGSL helper (use `select()`), integer `%` in
  shared neighbour helpers, and a storage write inside nested `if`s (write it always, unchanged when nothing applies).
- Runs start with uneven air drawn at random (`unevenAir.ts`). A test that compares runs or small differences imports `./even-air` first.
  After a change to how outside air comes in, run `smoke-inflow`, `smoke-edge-storms`, `smoke-storm-placement` and `smoke-wrap-edges` on both.
- What the synoptic model (`src/synoptic`) adds goes through `src/sim/largeScale.ts` in both. Run
  `smoke-synoptic-model`, `smoke-synoptic-shaping` and, on a graphics card, `smoke-webgpu-synoptic`.
- The synoptic model itself also exists twice: `ChannelModel.ts` (processor) and `channelWgsl.ts` (graphics card). Change both
  together and run `smoke-webgpu-channel`, which compares them. On the card the air stays there between steps: call `home()` in
  the worker before anything reads or changes it in memory. Widths near the walls are in degrees, not in rows.
- The synoptic model can run windows with finer cells inside the hemisphere (`domains.ts`, `Nest` in `ChannelModel.ts`):
  they take the outer air along their edges and give nothing back. Anything that changes the whole map has to reach the
  windows too (`changeBoth`, `rederive` in the worker). On the card large passes are cut into tiles: cell passes by layers,
  column passes by rows. Run `smoke-synoptic-nest` and `smoke-webgpu-channel`.
- Layers may differ in thickness: never use `g.dz` for a height or a slope, but `g.lv` (`levels.ts`) or `lev` and
  `line` in WGSL. Run `smoke-layers`, `smoke-clear-air`, `smoke-webgpu-layers` and `smoke-webgpu-clear-air`.
- On the graphics card a field and its `Next` buffer trade places (`trade()`) instead of being copied, and the packed and
  single copies of the moisture fields are brought in line only when something reads them (`passedOn()`). Call it before
  a new pass reads the other kind. A dispatch takes at most 65535 groups per axis: use `rowsOfGroups()`.
- For a change that should only be faster, compare the fields bit by bit before and after. Fix
  `Math.random` first: the land mask is drawn at random on every rebuild.

## What makes it slow

- The 3D view and the physics share one graphics card. Every trip from the worker to the card and back
  waits behind the frame being drawn, so read results back together, in one trip.
- In the 3D view nearly all time goes into the ray march (`src/render/shaft/shaftShader.ts`). With
  "Sharpen over time" on, slower cards trace one ray of every 2×2 block per frame and `shaftPasses.ts`
  puts the round of four together. Anything in the shader that depends on the pixel must use
  `wholePixel()` and `uRes * uGrid`, not `gl_FragCoord` and `uRes`.
- On large grids (512 x 512 and up) nothing may take the page or the card for longer than about one frame. A new storm
  picture is got ready in small steps (`Staged` in `CloudRainRenderer.ts`, `packShapes.ts`, `volumeUpload.ts`), and the
  physics goes to the card in pieces of about 8 ms (`gpuPace.ts`). Add new work on a pack as a step of `stage()`, and
  call `breathe()` after new passes. What comes back from the card goes through the small
  shared buffers of `GpuFetch`: a 512 x 512 x 40 map holds some 2.5 GB on the card, and when memory runs out the browser
  restarts the graphics process. Never send part of a large 3D texture with
  `texSubImage3D` from an array, only from a buffer (`volumeUpload.ts`, `scripts/upload-race.cjs`). `scripts/big-grid-probe.cjs` counts late frames, `scripts/cloud-race.cjs` times the
  clouds of two versions in turns.
- Level of detail in the march: `ClearAir` tells rays how far they may jump, and when a large grid still takes too long
  `chooseGrid` traces one ray of every 3x3 block. That last one brings nearly all of the gain. Leaving out fine puffs far
  away was tried and gained nothing on an Intel card: time such ideas with `GRIDS=2` before keeping them.
- Under a sky full of storms there are tens of thousands of columns that can flash, and the page fires the flashes. Nothing in
  `flashSpawn.ts` may compare every storm, column or flash with every other. Run `smoke-lightning`, which times it.
- In the processor solver, work a face or a level out once and use it for all its cells, and allocate
  nothing per cell.
- On Windows the browser builds a 3D shader in the background for one output only. With two outputs it builds it a second
  time at the first draw, and nothing is drawn for those 10 to 30 seconds. So big shaders write one packed picture
  (`packedMain()` in `shaftShader.ts`, `drawPacked()`). `scripts/freeze-probe.cjs` shows what holds up the picture.
- Graphics timings drift with heat and with whatever else is running. Let the old and new version take
  turns inside one run, frame by frame, instead of comparing two runs. A shader that was just compiled can be several
  times slower until the driver has tuned it: run every version for half a minute first.

## Publishing

A push to `master` publishes the live site.
