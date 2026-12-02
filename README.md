<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.gif">
    <img src="assets/logo-light.gif" width="200" alt="canvas">
  </picture>
</p>

<p align="center">Every file in a folder as a micro render.<br>One block per project, a thread between the ones that reference each other.</p>

```
npx github:stackedlol/canvas
```

Type the folder that holds your work, look at what it found, press **Allow**.
It is read on your machine; the renders are kept in `~/.canvas`.

![Naming a folder, allowing it, and the canvas filling in](assets/setup.gif)

Hover a render to bring it forward. Click it to open the real file.

![Renders swelling under the pointer while their neighbours flow aside](assets/hover.gif)

Switch the blocks between a packed **Grid** and a loose **Mass**.

![Blocks morphing from grids into round clouds](assets/mass.gif)

<br>

Needs Node 22 and Chrome, or any Chromium browser (`CHROME_PATH` picks one). `ffmpeg` is optional, for video frames.

```
npx github:stackedlol/canvas ~/projects      # name the folder up front
npx github:stackedlol/canvas --port=4000     # default 3015
```

`/` search · `0` fit · `v` grid or mass · `s` cycle kinds · `t` light or dark · `r` render what changed · arrows step · `[` panel
