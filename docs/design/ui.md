# CamDeck v1 UI

Phone UI for the host app and the guest browser page. Build only the screens in this doc. Pair it with `AGENTS.md` and issues #2–#6.

v1 is a manual switcher: one room, one program, one destination. The host cuts by tapping a tile. Presets only change pacing constants. They do not drive the cut.

## Screens

1. **Host / Create** — one button, no account.
2. **Host / Room** — invite, low-res grid, tap to cut, pacing hint, one program status.
3. **Guest / Join** — QR landing, one permission tap.
4. **Guest / Live** — "You're live", then Leave.
5. **States** — `empty`, `permission-denied`, `reconnecting`, `host-waiting`. Same names in code and copy.

Portrait phone only. No tablet layout, no desktop layout.

## Host / Create

First screen after launch.

- Title: `CamDeck`
- One full-width button: `Create room`
- No sign-in, no name, no "forgot password", no guest path on this screen.

Tapping `Create room` opens **Host / Room** and asks once for camera and microphone. Room creation still succeeds if the host denies permission.

## Host / Room

The only host screen during a show. Top to bottom:

1. Program status
2. Invite
3. Preset labels
4. Hint
5. Preview grid (takes the remaining height, including the thumb zone)

```
┌───────────────────────────┐
│ OBS · Live                │
├───────────────────────────┤
│ Invite · camdeck.app/r/k7 │
├───────────────────────────┤
│ Podcast  Hype  Host-anchor│
│ Hold · 3s                 │
├─────────────┬─────────────┤
│ PROGRAM     │             │
│ Host        │ Guest 1     │
├─────────────┼─────────────┤
│ Guest 2     │ Empty       │
└─────────────┴─────────────┘
```

### Program status

One line, one destination.

| Line | When |
| --- | --- |
| `Choose where program goes` | No destination yet |
| `YouTube · Off` | YouTube selected, not sending |
| `YouTube · Connecting` | YouTube handshake |
| `YouTube · Live` | YouTube is receiving program |
| `OBS · Off` / `Connecting` / `Live` | Same three words for OBS |

Words are fixed: destination is `YouTube` or `OBS`; connection is `Off`, `Connecting`, or `Live`. Do not add a second destination to the line.

Tap the line to open one sheet, `Send program to`:

- `OBS` — show the single ingest URL to paste into OBS. No account.
- `YouTube` — one stream-key field. The key stays on the device. No Google sign-in.

Picking one replaces the other. Closing the sheet returns to the same room screen. No wizard, no destination list.

### Invite

The QR code and the join link are the same URL.

- Before the first guest: QR is large, link under it, `Copy link` beside the link.
- After the first guest is publishing: collapse to one row, `Invite`, with the shortened link. Tapping `Invite` expands the QR again.

No password, no waiting room, no approval step.

### Grid

2–5 tiles. Every tile is the low simulcast layer. Do not show a quality picker or an HD badge.

- Slot 1 is the host camera, label `Host`. It becomes program when it first publishes.
- Later guests are `Guest 1`, `Guest 2`, in join order. Do not ask for a name.
- Show one `empty` slot after the last guest until five cameras are in the room. At five, show no empty slot. Before any guest, show `Host` plus one `empty` slot.
- Two cameras: stacked, each about half the grid. Three to five: two columns. Gap 8px. The tile is the hit target, so it stays large at five.

**Program.** The live tile has a 4px amber ring (`#FFD400`) and the word `PROGRAM`. Both together. Color is not the only signal. Exactly one tile is program.

**Cut.** Tap a live tile that is not program. The ring and the word move to that tile. One tap, no confirm, no long-press, no "take" button. Tapping the program tile does nothing. Tapping `empty`, `reconnecting`, or `permission-denied` does nothing.

This tap is the manual override. It always cuts, including while the hint says Hold or Cooldown.

### Hint

One line under the presets. It reports the pacing stub. It never disables a tile.

| Hint | When |
| --- | --- |
| `Tap a camera to cut` | Ready, and the host has not cut yet this session |
| `Ready` | Hold and cooldown are clear |
| `Hold · 3s` | Inside the preset's minimum hold; seconds count down |
| `Cooldown · 2s` | Inside the preset's cooldown; seconds count down |

Do not draw a meter, a timeline, or a hysteresis control. After a cut, show `Hold`, then `Cooldown`, then `Ready`.

### Presets

Three labels. Exactly one is selected. Default `Podcast`.

`Podcast` · `Hype` · `Host-anchor`

The label is the whole control. Do not show seconds, sliders, descriptions, or an Auto switch. The selected id (`podcast`, `hype`, `host-anchor`) is what the pacing stub reads. Changing preset does not cut and does not start a director. `Host-anchor` does not mean the UI pulls back to the host tile by itself.

## Guest / Join

The QR opens this page in the phone browser. First paint is this screen. No splash, no redirect, no app-store banner, no cookie wall, no account.

- Title: `CamDeck`
- Line: `The host needs your camera and mic.`
- One full-width button: `Join with camera`

That tap is the only step before the browser permission prompt. Ask for camera and microphone together. When both are granted, publish and go straight to **Guest / Live**.

Budget from scan to the permission prompt: under 5 seconds on a normal phone connection. To hit it, ship the button in the first response, and do not load an install interstitial or a settings route.

## Guest / Live

```
┌───────────────────────────┐
│                           │
│       self view           │
│                           │
│       You're live         │
│  The host can see and     │
│  hear you.                │
│                           │
│  [ Leave ]                │
└───────────────────────────┘
```

- Large line: `You're live`
- One line under it: `The host can see and hear you.`
- One full-width button at the bottom: `Leave`
- Self view only. No grid, no mute, no camera flip, no device list, no quality menu.

`Leave` asks once: `Leave the show?` with `Stay` and `Leave`. `Leave` drops the guest and returns to **Guest / Join** with the button labeled `Join again`. No account leftover, no "rate the app".

## States

Use these ids in components and in analytics. Do not invent synonyms (`offline`, `denied`, `waiting`).

| Id | Where | What the person sees | What still works |
| --- | --- | --- | --- |
| `empty` | Host tile with nobody in it | Dashed tile, label `Empty` | Not a cut target. Invite stays usable. |
| `permission-denied` | Host tile, or the whole guest page | `Camera and mic are blocked.` Button: `Try again` | Host: QR and other tiles still work. Guest: `Try again` re-asks for both. One extra line if the browser will not re-prompt: `Allow camera and microphone for this site in the browser.` No screenshot tour. |
| `reconnecting` | A host tile, or Guest / Live | `Reconnecting…` on the tile or over the self view | Guest: `Leave` stays on. Host: that tile is not a cut target until picture returns. Other tiles still cut. |
| `host-waiting` | Guest page only | `Waiting for the host` when the room exists and the host is not in it. `This room is not available` when the link is dead. | `Leave` only. No settings. |

`permission-denied` means camera or mic (or both) was refused. Partial grant is still this state until both are on.

## Layout rules

- One hand, portrait. Primary actions are full-width and at least 56px tall. Put them in the bottom third, except the host cut, which is the tile itself. The grid owns the thumb zone so a cut does not fight a preset.
- Outdoors: near-black background `#0B0B0C`, text `#FFFFFF`, secondary text no dimmer than `#C8C8C8`. Type at least 17px. Tile labels 17px semibold. Status 17px.
- Program ring 4px `#FFD400` plus the word `PROGRAM` in white. Live state also uses the word `Live`, not color alone.
- Respect safe areas. No icon-only actions, no hover, no side nav, no top-corner cut button.
- Do not put the preset row on the bottom edge. A missed cut must not change the preset.

## Do not design

Leave these out of mocks and out of the component tree:

- A second program destination, a destination list, or "add output"
- Overlay editor, lower thirds, scoreboard, cloud graphics
- Accounts, avatars, display names, follower counts
- An ML director, auto-cut, confidence, or a preview of "who the model would pick"
- Clip button, record, export, or replay
- Chat, reactions, per-tile mute, audio mixer, background blur
- A guest app install, a guest settings stack, a guest multiview

Program audio stays continuous across a cut. That is playback behavior, not a control, so it has no UI.
