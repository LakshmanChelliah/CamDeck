# CamDeck

CamDeck is a mobile-first live switcher for 2–5 phones. The host runs a host app. Guests join from the phone browser by scanning a QR code. There is one program output.

## v1 only

Ship these three slices, and nothing else:

1. **WebRTC room + QR browser ingest.** Guests join a room from the browser via QR. No native guest app.
2. **Host low-res grid + manual cut.** The host sees a low-resolution multiview and cuts by hand. A switching state machine comes later.
3. **One program out.** A single RTMP or WHIP/SRT output to YouTube or OBS.

A QR guest-ingest spike is already in progress on a separate branch. Read open pull requests before starting slice 1. Do not duplicate it.

## Deferred

Do not build these in v1:

- Accounts
- Overlays
- Multi-destination fan-out
- ML director
- Multi-angle clip export

If a change needs one of these, leave it out of the pull request.

## Engineering rules

- No phone-to-phone mesh. One SFU.
- Simulcast. The grid subscribes to the low layer only.
- Full bitrate only for the active program camera, plus one pre-warmed next camera.
- Never composite five full-resolution feeds.
- Video cuts must not pop audio. Keep a continuous mix, or a short crossfade.
- Push back on anything that adds egress, heats the phones, or makes a switch take more than 500 ms.

## Tiers

- **Free:** LAN / OBS, with minimal cloud egress.
- **Paid:** cloud relay.

Do not add secrets, API keys, or cloud vendor accounts to the repo.

## How to work

- Small vertical slices. One slice per pull request.
- Open a pull request. Do not expand v1 to pull a deferred feature in alongside the slice.
- Stay inside the three v1 slices above.
