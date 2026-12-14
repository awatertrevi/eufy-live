# Eufy Live

Live video of Eufy cameras, only while somebody is watching. The full description is in
[the repository](https://github.com/awatertrevi/eufy-live); this page is the short version.

## Setting up

1. Make sure the **Eufy Security WS** add-on runs with your Eufy account.
2. Start Eufy Live once with `cameras` empty and open the **Log**. It lists the cameras the Eufy add-on
   knows, ready to paste:

   ```yaml
   cameras:
     - name: doorbell
       serial: T8210P0000000000
     - name: carport
       serial: T8113N0000000000
   ```

   Paste them under **Configuration**, give them the names you like (lowercase, no spaces) and restart.
3. For every camera the log now prints two addresses. Add the integration **MJPEG IP Camera** once per camera
   with those addresses; leave user name and password empty. Home Assistant names the new entity after the
   address: open the entity's settings and change its entity ID to `camera.<name>_live`, so
   `camera.doorbell_live` for a camera named `doorbell`. To keep another id, set it as `entity` for that
   camera in the configuration.
4. Add the dashboard resource `/local/eufy-live/eufy-live-card.js?v=0.1.0` (JavaScript module). If Home
   Assistant had no `www` directory before, restart Home Assistant once.
5. Put the cameras on a dashboard:

   ```yaml
   type: custom:eufy-live-overview
   groups:
     - heading: Around the house
       cameras:
         - entity: camera.doorbell_live
           title: Doorbell
           icon: mdi:doorbell-video
         - entity: camera.carport_live
           title: Carport
   ```

## Options

| Option | Meaning |
| --- | --- |
| `eufy_ws` | Address of the Eufy Security WS add-on. The default is that add-on's own. |
| `cameras` | Per camera a `name` (part of the address and of the entity id) and its Eufy `serial`. Optional: `title`, `entity` (if the camera entity is not `camera.<name>_live`), `station` and `battery` (to override what the camera says about itself). |
| `width` | Width of the picture in pixels. Lower it on a small machine or a slow link. |
| `width_shared` | Width for a camera opened while another is being watched. Three quarters of `width` if left out. |
| `pause_after` | Seconds a battery camera is watched before the card asks whether you are still there. |
| `install_card` | Write the card to `/config/www/eufy-live/` at every start. |
| `clips_url`, `clips_token` | Address and token of [Eufy Clips](https://github.com/awatertrevi/eufy-clips), for event thumbnails and captions such as "Person at 14:31". |
| `clips_dashboard` | Dashboard path Eufy Clips is embedded on, for the **Recordings** button on a live view. |

## Good to know

- A battery camera is told to stop as soon as its last viewer leaves, and is paused after `pause_after`
  seconds of watching.
- A HomeBase streams one camera at a time: opening a second one takes over from the first.
- There is no sound.
- The add-on's port is not published on your network; only Home Assistant reaches it.
