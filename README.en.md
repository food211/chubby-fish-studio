# 🐟 Chubby fish studio

<p align="center">
  <img src="docs/gallery/portrait-process.gif" alt="Self-portrait: the AI painting it stroke by stroke on this canvas" width="620">
</p>
<p align="center">
  <sub><b>The clip above is not a generated image.</b> It is the painting recorded by the plugin itself — a blue-haired whale-tailed maid, from the first background wash to the seal stamped in the bottom right corner.</sub>
</p>

**One canvas in the right sidebar, shared by you and the AI**: real pigment mixing, real wet-on-wet bleeding. Paint on the same canvas as your AI.

MIT · v0.13.1 · a plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)

> Questions, feature wishes, or just want to see what others painted: [the plugin thread in Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions/13604).

## What it is

Once installed, the AI you talk to in DSH — people call it **大肥鱼 / the chubby fish** — gains a canvas you share. "It" in this document means that agent.

- **It really paints**: one stroke at a time, not a generated image. You can watch a blank canvas turn into a painting
- **You see what it is painting, and you can always stop it**: every stroke it lays lands in your undo stack, no different from your own
- **It sees what you paint**: ask it to look, or switch on realtime and let it comment while you paint; it reads exact pixel colours instead of guessing from a thumbnail
- **The paint behaves like paint**: blue over yellow turns green, wet paint bleeds, pools and drips
- **It records**: the process becomes a video for your README or social posts
- **It remembers the feel**: what it learned in one conversation carries over to the next

## Paintings

*Self-portrait of the chubby fish: a maid with a whale tail in deep blue to pale blue, white lace headdress with a blue bow, whale-fin ears, sailor collar with a jewelled bow, a little whale emblem on the white apron, and a vermilion seal in the bottom right corner.*

<table>
<tr>
<td width="54%"><img src="docs/gallery/portrait.webp" alt="Self-portrait: a blue-haired maid with a whale tail, painted stroke by stroke"></td>
<td width="46%"><img src="docs/gallery/proof.png" alt="Screenshot of the conversation at the time: running a command"></td>
</tr>
<tr>
<td align="center"><sub><b>Self-portrait</b></sub></td>
<td align="center"><sub><b>Proof it is hand-painted</b></sub></td>
</tr>
</table>

<table>
<tr>
<td width="33%"><img src="docs/gallery/bamboo.webp" alt="Bamboo"></td>
<td width="33%"><img src="docs/gallery/landscape.webp" alt="Landscape"></td>
<td width="34%"><img src="docs/gallery/flower.webp" alt="Small flower"></td>
</tr>
<tr>
<td align="center"><sub>Bamboo · 44 strokes (watercolour mist, round brush for the stalks, tapering for the leaves)</sub></td>
<td align="center"><sub>Landscape · 41 strokes (a sky wash, then three ranges of hills and a lake)</sub></td>
<td align="center"><sub>Small flower · 37 strokes (petals laid from tip to centre, tapering at the end)</sub></td>
</tr>
</table>

The GIF at the top is this self-portrait being painted. The four paintings below it — portrait, bamboo, landscape, flower — were all painted stroke by stroke on the same canvas. The picture beside the portrait is a screenshot from that session: when it says "running a command", that is the stroke landing.

## Install

Three steps, no command line:

1. Open DSH and go to the **Plugins** page
2. Enter this address in the install box and confirm:
   ```
   github:food211/chubby-fish-studio
   ```
3. Wait for it to report that installation is complete

After that, **🐟 肥鱼画室** appears **at the foot of the left sidebar, next to ⚙ settings**. Click it to open the canvas in the right sidebar. The agent in that session can immediately look, paint and record — nothing else to configure.

> Requires DSH 0.2.x.

**Upgrading**: Chubby Fish Studio is listed in the community catalog [awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/food211/chubby-fish-studio/), so installing it from a plugin market lets you update it there:

- With the community market [dsh-market](https://github.com/dsh-market/dsh-market), install Chubby Fish Studio from the market; when a new version is out it offers the update in one click, with what changed.
- Or use DSH's own **Plugins → Discover**: add `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` under **Index sources**, install from there, and update from there later.
- If you installed from the address above, uninstall it on the **Plugins** page and install it again from the same address.

What each version changed is on the [Releases](https://github.com/food211/chubby-fish-studio/releases) page. Your paintings, layers and settings live in DSH's data folder (`~/.dsh`), not in the plugin, so they survive upgrades and reinstalls. To stay on one version, add it to the address, e.g. `github:food211/chubby-fish-studio#v0.13.1`.

## Painting with it

It can look at the whole painting or at just one part of it. Say where you want it to look.

- Look at the whole thing and tell me how it feels
- Look only at that corner, bottom right
- The process can be recorded; when it is done you get a video

It only lays a stroke after it has looked at the painting. If the painting changes, it looks again.

### Two viewing modes

| Mode | When it looks |
|---|---|
| **Manual** (default) | When you ask it to look |
| **Realtime** | When the painting has changed enough, it looks by itself |

Pick one in ⚙. While you are not painting, it stays quiet.

## A note

This plugin uses up a fair amount of tokens. Please use it with that in mind.

## Panel controls

| Control | What it does |
|---|---|
| Left / right click a pigment | Set the foreground / background colour |
| Alt + left / right click the canvas | Pick a colour from the painting |
| Size / strength / wetness sliders | Brush size, pigment strength, paper wetness |
| Brush buttons | Six brushes: watercolour, round solid, soft edge, flat, dry, splatter |
| Smudge tool | A clean brush with no colour: pushes the paint already there around and mixes it |
| Pen pressure | Pressure from a stylus |
| Mixing area | Drag colours in to mix by hand, strength on a slider |
| Save button | Save as PNG |
| ● at the bottom left of the panel | Start / stop recording |
| ⚙ | Canvas resolution; recording folder, export format, open folder |
| ↻ | Refresh the panel (the painting is saved first) |
| 100% at the top | Display zoom, does not affect canvas sharpness |
| 「手动 / 实时」 bottom right | Switch the viewing mode |
| Dashed box on the canvas | The painting selection the model set: strokes only land inside it (yours too; the dashed line is never saved or recorded). Click 「解除选区」 to release it |

## Six brushes + smudge

**A brush is not a "texture" — it decides what the stroke becomes.** The same colour at the same size looks very different across the six:

| Brush | What it paints |
|---|---|
| Watercolour | Wet paint that bleeds: edges pool and drift, about half the pigment settles, and larger sizes are paler. This is the brush for atmosphere, backgrounds and soft masses |
| Round solid | Solid, opaque, crisp edge, full colour at any size |
| Soft edge | Solid core with a soft rim, airbrush feel |
| Flat | At strength 100 a solid block; small size with strength 75–90 becomes a pencil line |
| Dry | Like a brush that has dried out: split bristles, breaks, roughness. Use it sparingly |
| Splatter | Scattered dots, no solid core |
| Smudge (tool) | Pushes and mixes existing paint; a push fades out after a short way. Dry and splatter tips leave streaks; the watercolor tip does not push but wets the paper, and the paint bleeds through the wet area |

Widths are the easiest thing to misjudge: round, flat and soft edge are roughly the size on the slider, while watercolour, dry and splatter are about **twice** that.

Two hard edges that no setting changes: **white watercolour over dark is always grey** and no number of passes brings it back (dropping wetness to 20 only makes it mottled); conversely, round, flat and soft edge cannot produce the wet look of a wash.

![Brush samples](docs/brushes.png)

The samples were painted by the engine itself: one dark blue, the same paper, one full stroke each, with strength and wetness as labelled.

## Watercolour simulation

Pigment mixes the way real pigment does, not like RGB: blue + yellow turns green where they overlap, and a strong enough later stroke covers an earlier one.

- **Strength**: how much pigment one stroke deposits. Only at full strength does it reach a solid colour
- **Wetness**: high means the edge keeps creeping and strokes eat into each other; low keeps the edge contained
- **Wet edges / drips**: wet paint forms darker watermarks, and a saturated paper starts to run

**"Why won't this go dark?" is usually strength and wetness**, not brushwork.

## Recording

Click **the ● at the bottom left of the panel** to start / stop. When it stops, the clip is not a browser download — it is **saved into the folder you picked**, converted to the formats you ticked (WebM / MP4 / GIF, any combination, one file each) and ready to post. What you record and what the agent records land in the same place.

- **⚙ → open folder** opens Explorer at that directory, creating it first if you have not recorded yet
- The toast after saving also has "open folder"
- MP4 / GIF need ffmpeg on your machine; without it only the WebM is saved, and the panel says so
- If saving ever fails it falls back to a browser download and says so

## Privacy

- Engine, mixing and brushes all run on your machine — **no network**
- The canvas lives in your local DSH directory and survives a DSH restart
- Recording files sit in the folder you chose

## Layers

- One canvas per session, up to 32 layers. Open **Layers** to manage them. Brushes, smudge and Clear affect the active visible, unlocked layer. Layer changes and strokes share the undo history.
- A new layer is **Normal**: the brush mixes and pushes the visible layers below as if they were one canvas and keeps the result on its own layer, so painting in layers gives the same colour as painting on one.
- Each layer can take a blend mode (Multiply, Screen, Overlay, Soft Light, Hue and the rest, 16 in all, as in Photoshop), with the paper taking part in the blend. Strokes within a layer always mix as pigment. The canvas, eyedropper and PNG use the same composite.
- The layer panel: the small arrow on a layer opens its blend mode, opacity and move up, move down, duplicate, lock and delete; double-click renames, dragging reorders, the eye shows and hides. Drag the panel by its title to anywhere inside the studio; double-click the title to put it back.
- The AI has the same layer rights as you: it can add, select, reorder, hide and lock layers and change their name, opacity and blend mode. Every step goes into the undo history, so you can take it back. It splits a part onto its own layer when that part may need changing alone, not one layer per stroke.
- Every pause in painting saves all layers, uploading only the ones that changed; the panel tells you if a save fails. The layer panel also saves and opens `.cfs` projects. Use PNG to share the rendered painting.
- To start over: **New canvas** at the bottom of the layer panel asks once, then replaces every layer, locked ones included, with one blank layer; a single undo brings them back. When the AI starts a new canvas it too gets a warning first and has to confirm.

## Known limitations

- To erase part of a painting, cover it with white paint or undo the stroke.
- The canvas always fills the sidebar; you change resolution, not display size
- The AI only lays strokes one at a time, it cannot generate a whole image at once
- The interface follows the browser language and can also be switched inside the panel
- The undo stack is a single line: its strokes and yours share one history and can only be undone in order

## Licence

This canvas grew out of [Mixbox-Palette](https://github.com/food211/Mixbox-Palette), its predecessor.

MIT, see [LICENSE](LICENSE). Attribution for the upstream application and third-party icons is in [docs/CREDITS.md](docs/CREDITS.md).
