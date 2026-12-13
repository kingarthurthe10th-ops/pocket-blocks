# Pocket Blocks

Make games with blocks on your PC and play them on a Nintendo 3DS.

Pocket Blocks is a block-coding editor (a fork of the TurboWarp editor) with a 3DS compiler built in.
It turns a project into a `.3dsx` for the Homebrew Launcher and a `.cia` for the HOME Menu. A small C player on
the 3DS runs the game.

- **Both screens:** new projects get a 400 × 480 stage, with the top screen above and the touch screen below.
  Sprites can move between them. Ordinary 480 × 360 `.sb3` projects still work.
- **Real 3D:** give each sprite a 3D depth. The 3DS slider sets how strong it is. Preview it on the PC with
  red/cyan glasses.
- **3DS blocks:** buttons, the circle pad and the C-stick, touch, tilt, the gyro and the accelerometer, shake,
  the cameras, the microphone, save data, the battery, and the screen lights.
- **Pen layers:** besides the normal pen layer behind the sprites, a top pen layer that draws and stamps over
  sprites and moves front, back, forward or backward like a sprite.
- **Virtual 3DS:** a 3D console beside the editor. Click its buttons, drag its sticks and touch screen, and tilt or
  turn it to test motion. Look at it from the side to see the 3D layers.
- **Multiplayer:** nearby (3DS local wireless), same Wi-Fi, or online through a small relay server. Players
  connect directly to each other when their routers allow it.
- **Install over Wi-Fi:** scan a QR code with FBI, or press **Send to my 3DS**.

The full guide is in [GUIDE.md](GUIDE.md).

## Download

Get the latest Windows build from [Releases](../../releases). Unzip it anywhere and run **Pocket Blocks.exe**.
On the 3DS you need custom firmware with the Homebrew Launcher, or FBI for `.cia` files.

## Building from source

You need [Node.js](https://nodejs.org) 20 or newer and Git Bash. To build the 3DS player you also need
[devkitPro](https://devkitpro.org) with `3ds-dev`, `3ds-curl`, `3ds-mbedtls` and `3ds-zlib`.

```sh
# the editor (TurboWarp scratch-gui fork)
cd gui && npm ci && cd ..
bash app/update-editor.sh          # builds gui/ and copies it to app/editor

# the 3DS player
./dkp.sh "$PWD/runtime" make       # runs make inside devkitPro's shell
cp runtime/pbplayer.elf app/tools/

# the desktop app
cd app && npm ci && npx electron .
```

`app/tools/` also needs `3dsxtool.exe`, `makerom.exe` and `bannertool.exe`. See
[app/tools/README.md](app/tools/README.md) for where they come from. The release zip has them too.

| Part | Folder |
| --- | --- |
| Editor (TurboWarp fork) | `gui/`; the Pocket Blocks parts are in `gui/src/lib/pocketblocks/` and `gui/src/components/pb-screen-mask/` |
| Desktop app (Electron) | `app/` |
| Compiler and packager | `app/compiler/` (`node app/compiler/package.js game.sb3 outDir`) |
| 3DS player (C, citro2d) | `runtime/` |
| Online relay | `app/relay/server.js` (`node server.js [port]`, default 47820 TCP + UDP) |
| Tests | `tests/` |

**Tests**
- `tests/run_tests.sh logic` runs the player in a headless Azahar emulator. Set `AZ3DS` to your wrapper.
- `node tests/p2p_pc_test.js` runs the network tests without a 3DS.
- `cd app && npx electron . --selftest <outDir> ../tests/ui_steps_v3ds.json` drives a hidden editor window and
  saves screenshots.

## Licence

Pocket Blocks is free software under the **GNU General Public License v3.0**; see [LICENSE](LICENSE).

It is built on:
- [TurboWarp](https://turbowarp.org)'s scratch-gui, scratch-vm and scratch-render (GPL-3.0 / MPL-2.0 / BSD), which
  come from the Scratch project's open-source code;
- [libctru, citro3d and citro2d](https://github.com/devkitPro) (zlib);
- curl (curl licence), Mbed TLS (Apache-2.0) and zlib;
- the tools listed in [app/tools/README.md](app/tools/README.md);
- fonts under the SIL Open Font License (`app/compiler/fonts/`).

Pocket Blocks is not made, endorsed or supported by the Scratch Foundation, MIT, TurboWarp or Nintendo.
Scratch is a project of the Scratch Foundation. "Nintendo 3DS" is a trademark of Nintendo.
