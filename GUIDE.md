# Pocket Blocks

Pocket Blocks is a Scratch-style editor that turns your projects into 3DS games (.3dsx and .cia).
To open it, run **Pocket Blocks.exe** from the download (or the **Pocket Blocks** shortcut, if you made one).

## Making a game

The editor works like Scratch: sprites, costumes, sounds, the paint and sound editors, extensions and
"My Blocks". Projects open and save as normal `.sb3` files.

**Both screens.** A new project uses both 3DS screens, so the stage is 400 × 480:
- y from 0 to 240 is the top screen (x from −200 to 200);
- y from 0 to −240 is the touch screen, which is narrower (x from −160 to 160);
- the striped bars show the parts of the touch screen area that don't exist on the 3DS;
- sprites can move freely between the two screens.

An ordinary Scratch project (480 × 360) still works: it is shrunk onto the top screen and also copied to the
touch screen, where tapping works like the mouse (turn the copy off in **3DS ▸ Settings**). The editor shows it the
same way: the stage sits on the top screen and the copy below it, and clicking the copy works like clicking the stage.
**3DS ▸ Use both screens** switches a project between the two layouts.

**3D.** Each sprite has a **3D depth** box under its name (this is also where the Top/Bottom screen buttons are):
- positive numbers pop out of the screen, negative numbers sink in;
- the 3DS slider sets how strong the effect is;
- to check it on the PC, turn on **3DS ▸ 3D preview** and use red/cyan glasses, or open the virtual 3DS (below)
  and look at its top screen from the side.

**3DS blocks (red).**
- Buttons, the circle pad and the C-stick.
- Touch position.
- Moving sprites between screens, and 3D depth.
- Tilt and shaking, the camera, the microphone.
- Saving data to the SD card.
- Battery level.

While you test in the editor, the PC keyboard stands in for the 3DS buttons; **3DS ▸ 3DS controls and help** has the full list.

**Motion blocks.** They read the console the way the 3DS does:
- **accelerometer** x, y, z in g. x points right, y comes out of the touch screen, z points at you, so a 3DS lying
  flat on a table reads 0, −1, 0.
- **tilt left/right** is positive when the right side goes down. **tilt forward/back** is positive when the edge
  nearest you goes down. Both are in degrees.
- **gyro spin speed** is in degrees per second. **pitch** is nodding forward and back, **yaw** is turning while flat on
  a table, and **roll** is rocking side to side.

**Pen layers.** The Pen has two layers:
- the **normal** pen layer is behind every sprite, as in Scratch;
- the **top** pen layer sits among the sprites. **draw on [top] pen layer** makes this sprite's pen lines and stamps go
  on it (**draw on [normal] pen layer** switches back). It starts at the front the first time it's used;
- **move top pen layer to [front/back]** and **move top pen layer [forward/backward] (1) layers** move it like a
  sprite, and sprites moving between layers count it as a layer too;
- **erase [top] pen layer** clears only that layer; **erase all** clears both;
- clones draw on the same layer as the sprite they were made from, and clicks pass through pen drawings.

**Virtual 3DS.** **3DS ▸ Virtual 3DS** opens a 3D console beside the editor that plays the project as the 3DS
would:
- click its buttons, drag the circle pad, the C-stick and the 3D slider, and click or drag on the touch screen. The
  3DS blocks and "when key pressed" see exactly what the console would report, using the game's button mapping;
- drag the console to tilt and turn it. The tilt, accelerometer and gyro blocks feel the motion, and **Shake** starts
  "when 3DS is shaken";
- right-drag to walk around it without moving it, and scroll to zoom;
- with the 3D slider up, each depth is drawn as its own layer at the height the 3DS's 3D puts it. Look at the top
  screen from the side to see sprites float above it or sink into it;
- the strip under the console shows what the blocks read. **Lay flat** puts it back down;
- the PC keyboard still works while it's open, and the window can be dragged and resized.

**Network blocks (blue).**
- **get / post** fetch web pages and APIs; **item of JSON** reads a value out of the reply.
- **host room** and **join room** have three modes:
  - **nearby** uses the 3DS local wireless (no internet needed);
  - **same Wi-Fi** finds other players on the same network;
  - **online** goes through a relay server.
- **send … to …** sends any text or number to everyone or to one player; **when I receive a message** runs on the receiving side.
- **Shared values** are for things like player positions: every player sets their own with **set my shared … to …**,
  and reads anyone's with **shared … of player …**. They are sent many times a second, which suits an online
  parkour game where everyone sees everyone else.
- For online rooms, run **3DS ▸ Run an online server on this PC**, and put this PC's address and port 47820 in
  **3DS game settings** (or use the **use online server** block). If 3DSes outside your home should connect, port 47820
  (TCP and UDP) must be opened on the router of the PC running the server. Players never open anything.
- **Peer-to-peer:** in online rooms the relay introduces the players to each other, and they then try to talk
  directly (UDP hole punching). That is faster and takes load off the server. When a router doesn't allow it, or a
  direct link stops working mid-game, everything quietly goes through the relay instead; messages are never lost or
  doubled. **connection to player …** says `direct`, `relay`, `local` (nearby / same Wi-Fi) or `me`; **ping to
  player …** gives the round trip in milliseconds. Direct links let players see each other's internet address; turn
  them off in **3DS game settings** if you'd rather everything went through the server.

## Building

**3DS ▸ Build for 3DS** asks for a folder and writes:
- `<title>.3dsx`, which runs from the Homebrew Launcher;
- `<title>.cia`, which installs to the HOME Menu with its own icon and banner.

After a build with a .cia, the window shows a **QR code**: on the 3DS open FBI ▸ Remote Install ▸ Scan QR Code
and point the camera at it. The 3DS downloads the game from this PC (same Wi-Fi needed; keep the window open until it
says Sent). If the 3DS can't reach it, pick another of this PC's addresses under the code.

**3DS ▸ Icon and banner** sets the HOME Menu pictures. Automatic makes them from the stage and the game's name. Or
upload any picture (SVG, PNG, JPG, GIF, BMP, WebP, AVIF, ICO), or press **Draw it in the paint editor** to draw them
with Scratch's own paint editor. Custom pictures are the costumes "icon" and "banner" of a hidden sprite called
"3DS Home Menu", saved in the project; the whole drawing is fitted into the 48 × 48 icon or 256 × 128 banner.
That sprite is left out of the game.

The game's name, author, button mapping, frame rate and online server are set in **3DS ▸ 3DS game settings**.

**Play in 3DS emulator** builds the game and opens it in Azahar. **Send to my 3DS** installs the .cia over Wi-Fi:
open FBI on the 3DS, go to Remote Install ▸ Receive URLs over the network, and press Send. Pocket Blocks finds the
3DS on the network by itself; you can also type the address FBI shows (extra text like `IP:` or `:5000` is fine).

## What doesn't carry over to the 3DS

When you build, the build window names any blocks that the 3DS skips.
- **Not supported:** video sensing, text-to-speech and translate.
- **Limited:** costumes are capped at 512 px, and sounds are converted to mono at 22 kHz.

## For changing Pocket Blocks itself

| Part | Folder | Rebuild |
| --- | --- | --- |
| Editor (TurboWarp fork, GPL-3.0) | `gui/` | `app/update-editor.sh` |
| Desktop app (Electron) | `app/` | — |
| Compiler and packager | `app/compiler/` | `node app/compiler/package.js game.sb3 outDir` |
| 3DS player (C, devkitPro) | `runtime/` | `./dkp.sh <runtime folder> make`, then copy `pbplayer.elf` to `app/tools/` |
| Online relay | `app/relay/server.js` | `node app/relay/server.js [port]` on any computer |
| Tests | `tests/` | `run_tests.sh logic`, `run_net.sh [online\|wifi] [direct\|block\|lossy]`, `node tests/p2p_pc_test.js` |
