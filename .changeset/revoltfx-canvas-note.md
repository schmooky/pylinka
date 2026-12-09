---
'@pylinka/revoltfx': patch
---

The README now says what happens on the CPU backends. Converted effects need WebGPU or WebGL2. On a WebGL1 renderer and on pixi's Canvas renderer the effect is created, `createPylinka` warns about the nodes it skips, and what draws is not the effect. No code change.
