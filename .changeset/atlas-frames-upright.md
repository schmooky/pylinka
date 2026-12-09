---
'@pylinka/core': patch
---

Texture atlases are now the right way up on the interpreted engine (`createParticles` from `@pylinka/core/webgl`) and on the WebGL1 CPU backend. Both uploaded the image with `UNPACK_FLIP_Y_WEBGL` set, while their shaders address it with v = 0 at the top row. The result was every frame drawn upside down and atlas rows counted from the bottom, so `row: 0` showed the last row. The compiled WebGPU and WebGL2 backends were always upright, so one project looked different depending on the backend.

If you compensated by flipping your sheet or by counting rows from the bottom for these two backends, undo that. Symmetric sprites (a round coin face, a soft puff) look the same as before.
