# Shaders

Volume raymarching for clouds/rain lives in `src/render/shaft/shaftShader.ts`
(GLSL3 fullscreen pass, driven by `src/render/CloudRainRenderer.ts`). The light
volume, detail noise and bloom passes are in `src/render/shaft/shaftPasses.ts`.
Night sky/ambient stay on Stormforge's dark-night floors; lightning trees come
from `src/render/shaft/boltTree.ts` and cover CG, IC, spider, anvil, cloud-to-air,
ribbon, bead, and sprite channels; their colour, by strength and by the air in
between, comes from `src/render/shaft/boltColour.ts`. Flashes are rolled on the wall clock, not only
when a physics step publishes.

Future GPU fluid passes can be added here as `.glsl` files and imported via Vite `?raw`.
