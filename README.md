# CamDeck

One room. One program out. Guests join from the phone browser with a QR code. The host sees a low-rate preview grid. A deterministic director cuts when a camera stays louder, and the host can still cut by hand. Microphones stay in the mix across a cut.

There is no app, no account, and no phone-to-phone mesh. One mediasoup worker inside this Node process is the SFU.

## Run

```bash
npm install
npm start
```

Open `https://127.0.0.1:4443`, accept the local certificate, and create a room. For a same-machine check, set the announced address to loopback so the browser and the SFU agree:

```bash
ANNOUNCED_IP=127.0.0.1 npm start
```

`npm test` checks the director, the switcher, the bitrate cap, and that the mediasoup worker starts. `npm run smoke` drives three fake cameras in headless Chrome, cuts, and writes a short program file.

## Two phones

Phones cannot use `localhost`. They have to reach this computer.

1. Put the laptop and the phones on the same Wi-Fi.
2. Start with the laptop’s LAN address: `ANNOUNCED_IP=192.168.1.20 npm start` (use the address `npm start` prints when you omit the variable, if that address is the Wi-Fi one).
3. On the host phone, open `https://192.168.1.20:4443`.
4. Accept the certificate warning. Android Chrome: Advanced → proceed. iPhone: a tap-through is not enough. AirDrop `certs/cert.pem` to the phone, install the profile, then enable full trust in Settings → General → About → Certificate Trust Settings. The name on the certificate must be the same host you open.
5. Create a room and scan the QR with the guest phone, or type the link. Allow camera and microphone. Leave the guest tab in the foreground.
6. The first camera is already the program. The second is armed as next (its full encode is already on). Tap another preview to arm it, then Cut. Space also cuts on a keyboard.
7. Use headphones on the host. Every guest mic is in the mix, and a cut does not tear that mix down.

UDP `40000–40099` and TCP `40100–40199` have to reach the computer from the phones. The first time you run, CamDeck writes a self-signed cert in `certs/`. That directory is local; do not commit it.

## What this process actually sends

| Feed | Who encodes it | Who receives it |
| --- | --- | --- |
| Preview, 320×180 at 8 fps, about 120 kbps | Every guest, always | Host grid only |
| Program, 720p24, about 1.5 Mbps | The live camera and the one armed next camera | Host program monitor, the small “next” thumbnail, and egress |
| Opus mic | Every guest, always | Host mix, and egress |

The server pauses a program producer that is neither live nor next, and it sets a REMB cap to match (about 200 kbps cold, about 1.7 Mbps hot). The browser also disables that capture track, so a cold phone should stop spending the 720p encode. Previews are a second track from a small canvas, not a scaled copy the SFU invented, because mobile Safari still cannot be trusted to simulcast.

Nothing on the server composites five full frames. A cut is a subscriber change: the armed picture is already decoding in the next thumbnail, and the monitor swaps elements.

The director listens to microphone energy and cuts when one camera stays louder than the program camera by the preset margin. It is not a model. When every microphone is under that preset's speech floor, the same hold, cooldown, and hysteresis can cut toward the low preview whose picture is changing. Each phone measures that as the mean absolute difference of coarse preview samples, on a 0–100 scale. Podcast/Chill waits, Hype/Sports cuts sooner, Game takes a small motion off a camera that is barely moving, and Host-anchor asks for a wider margin. A manual cut still takes the armed camera immediately. Changing preset does not cut.

Use this phone, above Cut, publishes the host phone into the room as a camera named Host. It stays off until that tap. Stop this phone unpublishes it. The show does not need it.

Arming a camera is the pre-roll (`PREROLL_MS` is 400 ms, shown as “Warming”); a manual cut is not refused while that timer is running. The room holds at most six guests. One host. Refreshing the host page rejoins with the in-memory host key.

## Record the program

The room starts in prep. The grid and the director run, and ffmpeg does not start. Tap **Record** to write the switched program on this computer. Tap **Stop** to close the file and return to prep.

The room starts in prep. The grid and the director run, and ffmpeg does not start. Tap **Record** to write the switched program on this computer. Tap **Stop** to close the file and return to prep. **All cameras** also keeps each phone's full picture on for the take and writes that phone beside the program file. The files stay on this computer. A guest phone does not keep a copy.

`program.flv` is the switched program. `cam-1-<name>.flv`, `cam-2-<name>.flv`, and so on are the cameras, in the order they joined. `clock.json` is the shared clock: `t0` is the wall-clock time Record was tapped, and every file has `offsetMs`, the milliseconds after `t0` when that file started. The same `t0=...;offsetMs=...` string is in each file's comment metadata, so the files can be aligned later.

```bash
EGRESS_URL=file:/tmp/camdeck-program.flv npm start
```

The folder is created under that file's directory, in `camdeck/<time>/`. A cut points a new video RTP stream at the same port and does not restart ffmpeg, so the audio mix is not rebuilt and does not pop. A guest joining or leaving changes the mic set and restarts ffmpeg; that moment can blip the program file.

Livestream is deferred: no RTMP, WHIP, YouTube, or OBS output in this proof. If ffmpeg cannot follow the new video SSRC, the room keeps running and `/api/state` shows the egress error. The director’s browser mix does not depend on ffmpeg.

## Why mediasoup in-process

LiveKit Cloud, or any hosted SFU, would need an account and a secret this repo does not have. Docker is not required here. mediasoup is one worker in the same process as the page and the WebSocket, which is the smallest thing that still gives a real SFU: phones send media up, not to each other.

**Latency.** A LAN program picture is typically a few hundred milliseconds behind the camera (encode, jitter buffer, decode). The SFU adds a forwarding hop, not a mix hop. Previews are allowed to be later and uglier. This is a director tool, not an in-ear monitor of the program.

**Battery.** A cold phone sends a tiny preview plus a mic. A hot phone also sends 720p. The host decodes every preview and at most two full pictures (program and the armed next camera). That is the cost of a cut that does not wait for a keyframe from a standing start. It is much cheaper than a mesh of full feeds, and more expensive than leaving the camera encoder off entirely.

**Egress and NAT.** The laptop (or a small VM you can actually reach) must be the announced ICE address. There is no TURN server. On a strict mobile NAT this will fail until the announced address is reachable; same-Wi-Fi is the path that works today. Egress costs one encode of the program, not five.

## Deferred

- Accounts, and any auth beyond the room code and the host key
- Graphics burned into the program (the on-air lamp is only on the phone)
- Livestream to RTMP, WHIP, YouTube, or OBS
- Shot detection, and any learned director
- More than one room per process, more than one egress destination
- Full-resolution ISO of every phone, clip export, and audio-follow-video crossfades
- TURN, and a publicly trusted certificate

## Layout

`server/` is the room, the switcher, and optional ffmpeg egress. `web/` is the host and the guest. Both are static pages bundled with esbuild because `mediasoup-client` has to run in the browser. State lives in memory and disappears when the process stops.
