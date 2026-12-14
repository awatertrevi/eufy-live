# Eufy Live

Live video of Eufy cameras in Home Assistant that **starts in a few seconds and stops by itself**, so
battery cameras go back to sleep the moment nobody is watching.

Tap a camera and you are watching it: as a card, as a tile in an overview, or as a pop-up from any dashboard
element. Close the pop-up, leave the dashboard, switch to another tab or kill the browser, and the camera is
told to stop.

![An overview with a tile per camera: its last picture, when it was watched and its battery level](docs/screenshots/overview.png)

<sub>The screenshots show the real card in Home Assistant on demo data: the camera pictures are drawings, not footage.</sub>

- **Battery cameras stay asleep** until somebody opens them. Overviews show the last picture from disk and
  never wake a camera.
- **Works in WebKit**, the engine of Safari and of the iPhone and Mac apps, where a camera stream often shows
  nothing.
- **Stops for certain**: when the last viewer leaves, when a viewer hangs without closing, when a pop-up is
  forgotten, and when the service itself is restarted. See [Battery](#battery).
- **Nothing extra to open up**: the browser only talks to Home Assistant, so it works wherever your Home
  Assistant does, also remotely.
- One small Node service with ffmpeg and no other dependencies, as a **Home Assistant add-on** or on any machine.

> Unofficial and not affiliated with Anker/Eufy. It builds on the
> [Eufy Security WS add-on](https://github.com/bropat/hassio-eufy-security-ws) and the protocols that add-on
> speaks, which can change with any firmware or app update.

## How it works

```
camera ── HomeBase ── Eufy Security WS add-on ── eufy-live ── Home Assistant ── browser or app
                       (H.264 / H.265 over P2P)   (ffmpeg → JPEGs)  (MJPEG camera,    (the card)
                                                                     camera proxy)
```

1. The card asks Home Assistant for the stream of a camera entity (an ordinary **MJPEG IP Camera**).
2. Home Assistant asks eufy-live, and eufy-live asks the Eufy add-on to start that camera's livestream.
3. The video is turned into JPEGs, ten a second, and passed back through Home Assistant.
4. When the last viewer's connection closes, eufy-live tells the camera to stop.

The stream is Motion JPEG on purpose. It is heavier than H.264, but every browser shows it without a player,
Home Assistant passes it on as it is, and there is nothing to buffer: the first picture is on screen as soon
as the camera is awake.

## Tested with

| Device | Model | Time to first picture |
| --- | --- | --- |
| eufyCam 2C / 2C Pro on a HomeBase 2 | T8113 on T8010 | 2.5 to 4.5 s |
| Video Doorbell (battery) on a HomeBase 2 | T8210 | 2.5 to 4.5 s |
| Video Doorbell Dual on a HomeBase 2 | T8224 | 3 to 4 s |
| Indoor Cam Pan & Tilt 2K | T8410 | under 1 s |

Measured in WebKit from tap to picture, at 10 to 12 frames a second. Hosts: a Raspberry Pi 4 (1280 wide,
about half a core per camera being watched) and a Home Assistant Green as add-on (960 wide, 10 to 20 % CPU
while one camera is watched). Other cameras the Eufy add-on can stream should work but have not been tried;
HomeBase 3 neither.

## Install as a Home Assistant add-on

You need the [Eufy Security WS add-on](https://github.com/bropat/hassio-eufy-security-ws) running with your
Eufy account. The Eufy integration for Home Assistant is not needed, but does no harm.

1. **Settings → Add-ons → Add-on store → ⋮ → Repositories** (recent versions of Home Assistant call add-ons
   "apps"), add `https://github.com/awatertrevi/eufy-live`, then install **Eufy Live**.
2. Start it once with the cameras left empty and open the **Log**: it lists the cameras the Eufy add-on knows,
   ready to paste into the configuration:

   ```yaml
   cameras:
     - name: doorbell
       serial: T8210P0000000000
     - name: carport
       serial: T8113N0000000000
   ```

   `name` becomes part of the address and of the entity id, so keep it short and lowercase. Restart the add-on.
   Which HomeBase a camera is on, and whether it runs on a battery, is asked from the camera.
3. Per camera, add the integration **MJPEG IP Camera** (Settings → Devices & services → Add integration) with
   the two addresses the log prints for it:

   | Field | Value |
   | --- | --- |
   | MJPEG URL | `http://<add-on host>:8791/doorbell/live.mjpeg` |
   | Still image URL | `http://<add-on host>:8791/doorbell/latest.jpg` |

   Leave user name and password empty. Home Assistant names the new entity after the address, something like
   `camera.<add-on host>_8791_doorbell_live_mjpeg`. Open the entity's settings and change its entity ID to
   `camera.doorbell_live`, which is the id the card expects for a camera named `doorbell`. (A version of Home
   Assistant that asks for a name here gives that id at once if you enter `Doorbell live`.) To keep another
   entity id, set it as `entity` for that camera in the add-on configuration, so the card knows which entity
   is which camera.
4. Add the card as a dashboard resource (Settings → Dashboards → ⋮ → Resources → Add resource, JavaScript
   module): `/local/eufy-live/eufy-live-card.js?v=0.1.0`. The add-on puts the file there. If your Home
   Assistant had no `www` directory before, restart Home Assistant once.

The add-on's port is not published on your network: only Home Assistant can reach it.

## On a dashboard

An overview with a tile per camera (best in a view of type **Panel**):

```yaml
type: custom:eufy-live-overview
groups:
  - heading: Around the house
    icon: mdi:home-outline
    cameras:
      - entity: camera.doorbell_live
        title: Doorbell
        icon: mdi:doorbell-video
        battery_of: camera.doorbell     # optional: an entity of the Eufy integration, for the battery level
      - entity: camera.carport_live
        title: Carport
  - heading: Garden
    cameras:
      - entity: camera.pool_live
        title: Pool
```

Each tile shows the camera's last picture and says what it is: "Watched 12 min ago", or with
[Eufy Clips](#with-eufy-clips) "Person at 14:31". A tap opens the live view as a pop-up.

![A doorbell live in a pop-up over the dashboard](docs/screenshots/live.png)

<p>
  <img src="docs/screenshots/phone-overview.png" width="260" alt="The overview on a phone">
  <img src="docs/screenshots/phone-live.png" width="260" alt="A camera live on a phone">
</p>

One tile, or one camera live in place:

```yaml
type: custom:eufy-live-tile
entity: camera.doorbell_live
title: Doorbell
```

```yaml
type: custom:eufy-live-card
entity: camera.doorbell_live
```

The pop-up from any dashboard element, such as an icon on a floor plan:

```yaml
type: state-icon
entity: camera.doorbell_live
tap_action:
  action: fire-dom-event
  eufy_live:
    entity: camera.doorbell_live
    title: Doorbell
```

Anything that would open Home Assistant's own detail window for one of these cameras opens the pop-up
instead. That window cannot show the stream, but it does read it for as long as it is open.

## Battery

Everything is built around a battery camera not staying awake by accident. Measured on an eufyCam 2C, by
asking the Eufy add-on whether the camera is still streaming:

| What happens | Camera stops after |
| --- | --- |
| The pop-up or dashboard is closed | 0.2 to 0.6 s |
| The browser or app is killed while watching | under 1 s |
| A viewer hangs without closing (phone out of range, frozen tab) | about 45 s |
| The pop-up is left open | 3 min, then "Paused to save the battery. Tap to keep watching." |
| Anything other than the card keeps reading the stream | 3.5 min |
| The service is stopped or restarted while somebody watches | at once |

![A live view that paused itself: "Paused to save the battery. Tap to keep watching."](docs/screenshots/paused.png)

`pause_after` sets the three minutes. Cameras on mains power are not paused. Tiles and state icons show a
picture kept on disk; refreshing them wakes nothing.

## Good to know

- **One camera per HomeBase at a time.** That is the HomeBase's limit. Opening a second camera on the same
  HomeBase takes over, and the first viewer reads "The HomeBase switched to Garden. Tap to watch this camera
  again."
- **No sound**, and no talking back.
- **Size**: about 3.5 Mbit/s per viewer at 1280 wide. A camera opened while another is being watched is sent
  smaller (`width_shared`). Lower `width` on a small machine or a slow link.
- **A HomeBase that stops answering**: the P2P session of the Eufy add-on can hang while it still looks
  connected. When a camera gives no video for 14 s, eufy-live has the add-on reconnect that HomeBase (at most
  once every two minutes). The first tap after such a hang fails; the next works.

## Settings

As an add-on these are the options on its Configuration tab; run by hand they are the keys of a JSON file.

| Setting | Default | Meaning |
| --- | --- | --- |
| `eufy_ws` | `ws://402f1039-eufy-security-ws:3000` | Address of the Eufy Security WS add-on |
| `cameras` | none | List of `name`, `serial` and optionally `title`, `entity`, `station`, `battery` |
| `width` | `1280` | Width of the picture in pixels |
| `width_shared` | three quarters of `width` | Width for a camera opened while another is being watched |
| `pause_after` | `180` | Seconds a battery camera is watched before the card asks |
| `install_card` | `true` | Add-on only: write the card to `/config/www/eufy-live/` |
| `clips_url`, `clips_token`, `clips_dashboard` | none | See [With Eufy Clips](#with-eufy-clips) |

Only when run by hand: `host` and `port` to listen on (default `0.0.0.0:8791`), `allow` (the one address
that may ask, normally Home Assistant's), `state_dir`, `card_dir`, `clips_dir` and `ffmpeg`.

Per camera, `station` (the serial of its HomeBase) and `battery` (`true` or `false`) override what the camera
says about itself; you should not need them.

## Without the add-on

On any machine with Node 22 or newer and ffmpeg that can reach the Eufy add-on's port (publish port 3000 in
that add-on's configuration):

```sh
git clone https://github.com/awatertrevi/eufy-live.git
cd eufy-live
cp deploy/config.example.json config.json    # then edit it
node eufy-live/server.mjs config.json
```

[`deploy/eufy-live.service`](deploy/eufy-live.service) is a systemd unit that also shuts the service off from
everything but Home Assistant. Point the MJPEG cameras at this machine's address. For the card, set `card_dir`
to a directory, start the service once, and copy the two files it writes there to `/config/www/eufy-live/`
on Home Assistant.

## With Eufy Clips

[Eufy Clips](https://github.com/awatertrevi/eufy-clips) shows the recorded clips of the same cameras. The two
know about each other:

![The overview next to Eufy Clips: tiles say "Person 3 min ago" and have a button to the recordings](docs/screenshots/with-eufy-clips.png)

- **Stills and captions**: with `clips_dir` (Eufy Clips' data directory on the same machine) or `clips_url`
  and `clips_token` (Eufy Clips elsewhere), a tile shows the newest event thumbnail and says "Person at
  14:31". Reading those never wakes a camera.
- **Recordings and Live**: with `clips_dashboard` set to the dashboard path Eufy Clips is embedded on (for
  instance `/dashboard-clips/clips`), a live view has a **Recordings** button that opens Eufy Clips on that
  camera, and Eufy Clips shows a **Live** button per camera.
- **Cameras that Eufy Clips records around the clock** (wired cameras, over RTSP): mark them `recorded: true`
  and set `clips_dir`. The live view then reads along with the segment being recorded instead of opening a
  second connection to the camera, and its tile shows the present. Do this for every camera Eufy Clips records:
  a livestream over P2P and the RTSP recording push each other out, so watching such a camera the ordinary way
  leaves a gap in its recording.

## Demo

To try the card without a camera in the house, or to work on it, there is a demo: a stand-in for the Eufy
add-on that sends drawn pictures as video, with the wake-up time of a battery camera.

```sh
npm run demo                    # the service with five cameras that do not exist
node demo/home-assistant.mjs    # a throwaway Home Assistant in Docker, set up to show them
```

The second command prints the address and the login. `npm run demo -- --clips` adds what Eufy Clips would:
event stills and the Recordings button. `node demo/home-assistant.mjs stop` removes the container again. The
screenshots in this README are taken from it by `node demo/screenshots.mjs`. Needs ffmpeg, and Docker for
Home Assistant.

## Tests

```sh
npm test
```

The tests run the whole service against a stand-in for the Eufy add-on that sends real H.264: a camera is
woken for a viewer, its video arrives as JPEGs, a second camera on the same HomeBase takes over, and a camera
is told to stop when its viewer leaves or the service quits. They need ffmpeg and no camera.

## License

[MIT](LICENSE)
