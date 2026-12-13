// Eufy Live: a tile per camera for an overview, and one camera live as a card or a pop-up.
// https://github.com/awatertrevi/eufy-live
//
// The card reads the camera entity's stream through Home Assistant itself instead of leaving it to
// an <img>: it then knows when a frame arrives, can reconnect a stream that ends or stalls, and
// closes the connection for certain when nobody is looking, which is what puts a battery camera
// back to sleep.
//
// Pop-up: give any dashboard element
//   tap_action: { action: fire-dom-event, eufy_live: { entity: camera.carport_live, title: Carport } }

// ---------------------------------------------------------------------------------------------------
// The cameras there are, by Eufy serial. The service writes the list next to this file:
//   { "clips_path": "/dashboard-clips/clips", "cameras": { "<serial>": { entity, title, pause_after } } }
// It says how long a battery camera may be watched before the card asks, which entities open the
// pop-up instead of Home Assistant's own detail window, and what links a live view to its recordings
// in Eufy Clips. Without the list the card still works with what its own configuration says.

let site = { cameras: {} };
const siteLoaded = fetch(new URL('eufy-live-cameras.json', import.meta.url), { cache: 'no-cache' })
  .then(response => response.json())
  .then(value => { site = { ...value, cameras: value.cameras || {} }; })
  .catch(() => {});
const serialOf = entity => Object.keys(site.cameras).find(serial => site.cameras[serial].entity === entity);
const cameraOf = entity => site.cameras[serialOf(entity)];

class EufyLiveCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display:block }
        figure { margin:0; position:relative; background:#141414; aspect-ratio:16/9; max-height:var(--eufy-live-max-height, calc(100dvh - 80px));
                 max-width:100%; margin:0 auto; overflow:hidden; border-radius:var(--eufy-live-radius, var(--ha-card-border-radius, 12px)) }
        img, canvas { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; display:block }
        output, .live { position:absolute; left:12px; padding:6px 12px; border-radius:6px;
                        color:white; background:#171717df; font:inherit }
        output { bottom:12px }
        output:empty { display:none }
        /* Bottom left: the cameras print their own name and clock along the top of the picture. */
        .live { bottom:12px; font-size:12px; font-weight:500; padding:4px 10px 4px 9px }
        .live::before { content:''; display:inline-block; width:8px; height:8px; margin-right:7px;
                        border-radius:50%; background:#e5484d }
        button { position:absolute; inset:0; width:100%; border:0; background:#141414b3; color:white;
                 font:inherit; font-size:16px; line-height:1.5; padding:0 24px; cursor:pointer }
        [hidden] { display:none }
      </style>
      <figure>
        <img alt=""><canvas hidden></canvas>
        <span class="live" hidden>Live</span>
        <output aria-live="polite"></output>
        <button type="button" hidden></button>
      </figure>`;
    this.figure = this.shadowRoot.querySelector('figure');
    this.poster = this.shadowRoot.querySelector('img');
    this.canvas = this.shadowRoot.querySelector('canvas');
    this.badge = this.shadowRoot.querySelector('.live');
    this.status = this.shadowRoot.querySelector('output');
    this.resume = this.shadowRoot.querySelector('button');
    this.resume.onclick = () => {
      this.paused = false;
      this.resume.hidden = true;
      this.start();
    };
    this.poster.onload = () => this.shape(this.poster.naturalWidth, this.poster.naturalHeight);
    this.frames = 0;
    this.visibility = () => document.hidden ? this.stop() : this.start();
    this.leave = () => this.stop();
  }

  setConfig(config) {
    if (!config.entity) throw new Error('entity is required');
    if (this.entity !== config.entity) this.stop();
    this.entity = config.entity;
    // Seconds of watching after which the card asks before it keeps a battery camera awake: what the
    // configuration says, otherwise what the service says about this camera.
    this.pauseAfter = Number(config.pause_after) || 0;
    if (config.pause_after === undefined) {
      siteLoaded.then(() => {
        if (this.entity !== config.entity) return;
        this.pauseAfter = Number(cameraOf(config.entity)?.pause_after) || 0;
        this.arm();
      });
    }
    this.start();
  }

  set hass(value) {
    this.ha = value;
    this.start();
  }

  connectedCallback() {
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pagehide', this.leave);
    window.addEventListener('pageshow', this.visibility);
    this.start();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('pagehide', this.leave);
    window.removeEventListener('pageshow', this.visibility);
    this.stop();
    this.paused = false;
    this.resume.hidden = true;
  }

  /** The doorbell is 4:3, the cameras 16:9: the frame takes the shape of what it shows. */
  shape(width, height) {
    if (width && height) this.figure.style.aspectRatio = `${width} / ${height}`;
  }

  /** Close the connection; the picture that was showing stays as it is. */
  stop() {
    this.run?.abort();
    this.run = undefined;
    clearInterval(this.watch);
    clearTimeout(this.retry);
    clearTimeout(this.pause);
    this.retry = this.pause = undefined;
    this.badge.hidden = true;
  }

  /** Stop until the viewer asks again, with the reason on the picture. */
  hold(message) {
    this.stop();
    this.paused = true;
    this.status.textContent = '';
    this.resume.textContent = message;
    this.resume.hidden = false;
  }

  /** Start the pause clock for a stream that is running; a reconnect leaves it running. */
  arm() {
    if (!this.pauseAfter || this.pause || !this.run) return;
    this.pause = setTimeout(() => this.hold('Paused to save the battery. Tap to keep watching.'),
      this.pauseAfter * 1000);
  }

  start() {
    const state = this.ha?.states[this.entity];
    if (!state || !this.isConnected || document.hidden || this.run || this.retry || this.paused) return;
    if (!this.frames) this.poster.src = state.attributes.entity_picture;
    this.status.textContent = 'Opening live view…';
    const run = this.run = new AbortController();
    const began = performance.now();
    this.frameAt = undefined;
    this.watch = setInterval(() => {
      const quiet = performance.now() - (this.frameAt || began);
      this.badge.hidden = !this.frameAt || quiet > 2500;
      // Waking a battery camera takes a few seconds; a stream that was running should not go quiet at all.
      if (quiet > (this.frameAt ? 6000 : 18000)) this.again();
    }, 1000);
    this.arm();
    const path = `/api/camera_proxy_stream/${this.entity}?token=${state.attributes.access_token}`;
    fetch(this.ha.hassUrl ? this.ha.hassUrl(path) : path, { signal: run.signal, cache: 'no-store' })
      .then(response => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return this.read(response.body.getReader(), run);
      })
      .then(() => this.again(run), error => {
        if (error.name !== 'AbortError') this.again(run);
      });
  }

  /** The stream ended, failed or went quiet: connect again shortly, keeping the pause clock running. */
  again(run = this.run) {
    if (!run || run !== this.run) return;
    run.abort();
    this.run = undefined;
    clearInterval(this.watch);
    this.badge.hidden = true;
    this.status.textContent = 'Reconnecting…';
    this.retry = setTimeout(() => { this.retry = undefined; this.start(); }, 1500);
  }

  /** Split the stream into its parts: each is a small header, a JPEG (or a closing remark) and a CRLF. */
  async read(reader, run) {
    let buffer = new Uint8Array(0);
    const text = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const joined = new Uint8Array(buffer.length + value.length);
      joined.set(buffer);
      joined.set(value, buffer.length);
      buffer = joined;
      for (;;) {
        const header = text.decode(buffer.subarray(0, 300));
        const end = header.indexOf('\r\n\r\n');
        if (end < 0) break;
        const length = /content-length:\s*(\d+)/i.exec(header.slice(0, end));
        if (!length) throw new Error('unexpected stream');
        const from = end + 4;
        const to = from + Number(length[1]);
        if (buffer.length < to + 2) break;
        const part = buffer.slice(from, to);
        buffer = buffer.subarray(to + 2);
        if (/content-type:\s*text\/plain/i.test(header.slice(0, end))) {
          // The service ended the stream on purpose, for instance for another camera on the same HomeBase.
          if (run === this.run) this.hold(text.decode(part) + ' Tap to watch this camera again.');
          return;
        }
        this.latest = part;
        if (!this.drawing) this.draw(run);
      }
    }
  }

  /** Show the newest frame; one that arrives while another is being decoded replaces the one waiting. */
  async draw(run) {
    this.drawing = true;
    try {
      while (this.latest && run === this.run) {
        const blob = new Blob([this.latest], { type: 'image/jpeg' });
        this.latest = undefined;
        const picture = await createImageBitmap(blob);
        if (run !== this.run) return picture.close();
        if (this.canvas.width !== picture.width || this.canvas.height !== picture.height) {
          this.canvas.width = picture.width;
          this.canvas.height = picture.height;
          this.shape(picture.width, picture.height);
        }
        this.canvas.getContext('2d').drawImage(picture, 0, 0);
        picture.close();
        this.frames++;
        this.frameAt = performance.now();
        this.canvas.hidden = false;
        this.badge.hidden = false;
        this.status.textContent = '';
      }
    } catch {
      // A frame that does not decode is skipped; the next one is a tenth of a second away.
    } finally {
      this.drawing = false;
    }
  }

  getCardSize() { return 5; }
}
customElements.define('eufy-live-card', EufyLiveCard);

// ---------------------------------------------------------------------------------------------------
// The overview: one tile per camera, in Home Assistant's own card style. The picture is the newest
// still and opens the live view; the line under the name says what the picture is and how old.
//
//   type: custom:eufy-live-tile
//   entity: camera.doorbell_live
//   title: Doorbell
//   icon: mdi:doorbell-video
//   battery_of: camera.doorbell    # entity of the Eufy integration, to find the battery level

const KINDS = { person: 'Person', vehicle: 'Vehicle', pet: 'Pet', crying: 'Crying', sound: 'Sound' };

/** "3 min ago", "at 14:31", "yesterday at 20:48", "on 12 Dec": as short as the distance allows. */
function when(at, now, locale) {
  const minutes = Math.round((now - at) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const then = new Date(at);
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);
  // The clock the user chose in Home Assistant, not the one the browser's language implies.
  const hour12 = { 12: true, 24: false }[locale?.time_format];
  const time = then.toLocaleTimeString(locale?.language || [], { hour: '2-digit', minute: '2-digit', hour12 });
  if (days === 0) return `at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  return `on ${then.toLocaleDateString(locale?.language || [], { day: 'numeric', month: 'short' })}`;
}

/** The line under a camera's name: what the picture is, not what the system did. */
function describe(caption, now, locale) {
  if (!caption) return '';
  if (caption.source === 'recording') return 'Now';
  if (caption.source === 'none') return 'No picture yet';
  if (caption.source === 'event' && caption.event) {
    return `${KINDS[caption.event.kinds.find(kind => KINDS[kind])] || 'Motion'} ${when(caption.event.at, now, locale)}`;
  }
  return `Watched ${when(caption.at, now, locale)}`;
}

/** The service describes each still in a JPEG comment, the first segment after the start marker. */
function readCaption(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || bytes[3] !== 0xfe) return undefined;
  const length = bytes[4] << 8 | bytes[5];
  try {
    return JSON.parse(new TextDecoder().decode(bytes.subarray(6, 4 + length)));
  } catch {
    return undefined;
  }
}

class EufyLiveTile extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display:block }
        ha-card { overflow:hidden; height:100% }
        button { font:inherit; color:inherit; border:0; margin:0; padding:0; background:none; cursor:pointer }
        .picture { display:block; position:relative; width:100%; aspect-ratio:16/9; background:var(--secondary-background-color) }
        .picture img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; opacity:0;
                       transition:opacity .3s ease-out }
        .picture img.shown { opacity:1 }
        .watched { position:absolute; bottom:8px; left:8px; padding:3px 9px 3px 8px; border-radius:999px;
                   background:#000000a0; color:#fff; font-size:12px; font-weight:500 }
        .watched::before { content:''; display:inline-block; width:7px; height:7px; margin-right:6px;
                           border-radius:50%; background:var(--error-color, #db4437) }
        .row { display:flex; align-items:center; gap:10px; padding:10px 6px 10px 10px }
        .shape { flex:none; display:flex; align-items:center; justify-content:center; width:36px; height:36px;
                 border-radius:50%; color:var(--state-icon-color, var(--secondary-text-color));
                 background:color-mix(in srgb, currentColor 14%, transparent); --mdc-icon-size:22px }
        .recent .shape { color:var(--primary-color) }
        .info { flex:1; min-width:0; display:flex; flex-direction:column; text-align:left }
        .primary { font-size:14px; font-weight:500; line-height:20px; letter-spacing:.1px; color:var(--primary-text-color);
                   overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
        .secondary { font-size:12px; line-height:16px; letter-spacing:.4px; color:var(--secondary-text-color);
                     font-variant-numeric:tabular-nums; min-height:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
        .battery { flex:none; display:flex; align-items:center; gap:1px; font-size:12px; color:var(--secondary-text-color);
                   font-variant-numeric:tabular-nums; --mdc-icon-size:18px }
        .battery.low { color:var(--warning-color, #ffa600) }
        .clips { flex:none; width:40px; height:40px; border-radius:50%; color:var(--secondary-text-color); --mdc-icon-size:22px }
        .clips:hover { background:color-mix(in srgb, currentColor 10%, transparent) }
        button:focus-visible { outline:2px solid var(--primary-color); outline-offset:-2px }
        [hidden] { display:none }
        @media (prefers-reduced-motion:reduce) { .picture img { transition:none } }
      </style>
      <ha-card>
        <button type="button" class="picture"><img alt=""><span class="watched" hidden>Live</span></button>
        <div class="row">
          <span class="shape"><ha-icon></ha-icon></span>
          <button type="button" class="info"><span class="primary"></span><span class="secondary"></span></button>
          <span class="battery" hidden><ha-icon></ha-icon><span></span></span>
          <button type="button" class="clips" title="Recordings" aria-label="Recordings" hidden><ha-icon icon="mdi:filmstrip-box-multiple"></ha-icon></button>
        </div>
      </ha-card>`;
    const $ = selector => this.shadowRoot.querySelector(selector);
    this.row = $('.row');
    this.picture = $('.picture');
    this.image = $('img');
    this.watched = $('.watched');
    this.icon = $('.shape ha-icon');
    this.primary = $('.primary');
    this.secondary = $('.secondary');
    this.batteryChip = $('.battery');
    this.clips = $('.clips');
    this.picture.onclick = $('.info').onclick = () =>
      openLive({ entity: this.config.entity, title: this.title, pause_after: this.config.pause_after });
    this.clips.onclick = () => openClips(this.serial);
    this.visibility = () => document.hidden ? this.rest() : this.wake();
  }

  setConfig(config) {
    if (!config.entity) throw new Error('entity is required');
    this.config = config;
    this.title = config.title || config.entity;
    this.primary.textContent = this.title;
    this.icon.setAttribute('icon', config.icon || 'mdi:cctv');
    siteLoaded.then(() => {
      this.serial = serialOf(config.entity);
      this.clips.hidden = !this.serial || !site.clips_path;
    });
    this.batteryEntity = undefined;
    this.loadedAt = 0;
    this.wake();
  }

  set hass(value) {
    const first = !this.ha;
    this.ha = value;
    if (first) this.wake();
    else this.label();
  }

  connectedCallback() {
    document.addEventListener('visibilitychange', this.visibility);
    this.wake();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this.visibility);
    this.rest();
  }

  rest() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stills are read from disk by the service, so refreshing them never wakes a camera. */
  wake() {
    if (this.timer || !this.ha || !this.config || !this.isConnected || document.hidden) return;
    const tick = () => {
      // A wired camera's still is the present and moves on; a battery camera's changes when it is watched or sees something.
      const every = this.caption?.source === 'recording' ? 10000 : 30000;
      if (!this.loading && Date.now() - (this.loadedAt || 0) >= every) this.load();
      this.label();
    };
    this.timer = setInterval(tick, 5000);
    tick();
  }

  async load() {
    const state = this.ha.states[this.config.entity];
    if (!state) return;
    this.loading = true;
    try {
      const path = `/api/camera_proxy/${this.config.entity}?token=${state.attributes.access_token}`;
      const response = await fetch(this.ha.hassUrl ? this.ha.hassUrl(path) : path, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      // Decoded before it is shown, so the tile goes from one picture to the next without a blank between.
      const probe = new Image();
      probe.src = url;
      await probe.decode();
      const old = this.url;
      this.url = url;
      this.image.src = url;
      this.image.classList.add('shown');
      if (old) URL.revokeObjectURL(old);
      this.caption = readCaption(bytes);
      this.failed = false;
    } catch {
      this.failed = true;
    } finally {
      this.loading = false;
      this.loadedAt = Date.now();
      this.label();
    }
  }

  /** The battery of the Eufy device a camera entity belongs to, found once through the entity registry. */
  battery() {
    if (this.batteryEntity === undefined) {
      const device = this.ha.entities?.[this.config.battery_of]?.device_id;
      this.batteryEntity = device && Object.keys(this.ha.states).find(id =>
        this.ha.entities[id]?.device_id === device && this.ha.states[id].attributes.device_class === 'battery') || null;
    }
    const level = Number(this.ha.states[this.batteryEntity]?.state);
    return Number.isFinite(level) ? level : undefined;
  }

  label() {
    if (!this.ha || !this.config) return;
    const now = Date.now();
    const caption = this.caption;
    const text = caption ? describe(caption, now, this.ha.locale) : this.failed ? 'No picture' : '';
    this.secondary.textContent = text;
    this.row.classList.toggle('recent', caption?.source === 'event' && now - caption.event.at < 10 * 60000);
    this.watched.hidden = !caption?.viewers;
    const level = this.battery();
    this.batteryChip.hidden = level === undefined;
    if (level !== undefined) {
      const step = Math.round(level / 10) * 10;
      this.batteryChip.firstElementChild.setAttribute('icon',
        step >= 100 ? 'mdi:battery' : step <= 0 ? 'mdi:battery-outline' : `mdi:battery-${step}`);
      this.batteryChip.lastElementChild.textContent = `${level}%`;
      this.batteryChip.classList.toggle('low', level <= 25);
      this.batteryChip.title = `Battery ${level}%`;
    }
    this.picture.setAttribute('aria-label', `${this.title}${text ? ', ' + text.toLowerCase() : ''}. Watch live`);
  }

  getCardSize() { return 4; }

  getGridOptions() { return { columns: 12, rows: 'auto', min_columns: 6 }; }
}
customElements.define('eufy-live-tile', EufyLiveTile);

// The whole overview: the tiles in one grid with the same space between them in both directions
// (Home Assistant's sections view sets columns further apart than rows), a heading above each group.
//
//   type: custom:eufy-live-overview
//   groups:
//     - heading: Around the house
//       icon: mdi:home-outline
//       cameras: [ { entity, title, icon, battery_of, pause_after }, ... ]

class EufyLiveOverview extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display:block }
        /* Three columns at most, so a group of three fills its row. */
        .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap:var(--gap);
                --gap:8px; max-width:1296px; margin:0 auto; padding:8px; box-sizing:border-box;
                /* A panel view strips its one card of corners and border; the tiles inside want them back. */
                --ha-card-border-radius:initial; --ha-card-border-width:initial; --ha-card-box-shadow:initial }
        h2 { grid-column:1 / -1; display:flex; align-items:center; gap:8px; margin:0; padding:12px 4px 4px;
             font-size:16px; font-weight:400; line-height:24px; color:var(--primary-text-color); --mdc-icon-size:18px }
        h2:first-child { padding-top:4px }
        h2 ha-icon { color:var(--secondary-text-color) }
      </style>
      <div class="grid"></div>`;
    this.grid = this.shadowRoot.querySelector('.grid');
    this.tiles = [];
  }

  setConfig(config) {
    if (!Array.isArray(config.groups) || !config.groups.length) throw new Error('groups is required');
    this.tiles = [];
    const children = [];
    for (const group of config.groups) {
      if (group.heading) {
        const heading = document.createElement('h2');
        if (group.icon) heading.append(Object.assign(document.createElement('ha-icon'), { icon: group.icon }));
        heading.append(group.heading);
        children.push(heading);
      }
      for (const camera of group.cameras || []) {
        const tile = document.createElement('eufy-live-tile');
        tile.setConfig(camera);
        if (this.ha) tile.hass = this.ha;
        this.tiles.push(tile);
        children.push(tile);
      }
    }
    this.grid.replaceChildren(...children);
  }

  set hass(value) {
    this.ha = value;
    for (const tile of this.tiles) tile.hass = value;
  }

  getCardSize() { return 12; }
}
customElements.define('eufy-live-overview', EufyLiveOverview);

// ---------------------------------------------------------------------------------------------------
// Pop-up: one at a time, on top of whatever dashboard asked for it.

let popup;

function closeLive() {
  if (!popup) return;
  clearInterval(popup.refresh);
  window.removeEventListener('keydown', popup.key);
  window.removeEventListener('popstate', closeLive);
  window.removeEventListener('location-changed', closeLive);
  // Removing the card from the page is what closes its stream.
  popup.host.remove();
  popup = undefined;
}

function openLive({ entity, title, pause_after }) {
  closeLive();
  const home = document.querySelector('home-assistant');
  if (!home?.hass || !entity) return;
  const host = document.createElement('div');
  host.attachShadow({ mode: 'open' }).innerHTML = `
    <style>
      .shade { position:fixed; inset:0; z-index:1000; background:var(--mdc-dialog-scrim-color, #00000052); display:flex;
               align-items:center; justify-content:center;
               padding:max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom)) }
      section { width:min(1180px, 100%); max-height:100%; display:flex; flex-direction:column; overflow:hidden;
                background:var(--ha-dialog-surface-background, var(--card-background-color, #fff));
                color:var(--primary-text-color); border-radius:var(--ha-dialog-border-radius, 24px);
                box-shadow:var(--ha-dialog-box-shadow, 0 8px 40px #0006);
                font-family:var(--ha-font-family-body, var(--paper-font-body1_-_font-family, inherit)) }
      header { display:flex; align-items:center; gap:4px; padding:8px 12px 8px 8px; min-height:48px }
      h2 { flex:1; margin:0 0 0 4px; font-size:20px; font-weight:400; line-height:28px; overflow:hidden;
           text-overflow:ellipsis; white-space:nowrap }
      button { font:inherit; color:inherit; border:0; background:none; cursor:pointer }
      .close { width:48px; height:48px; border-radius:50%; --mdc-icon-size:24px }
      .clips { display:flex; align-items:center; gap:8px; height:40px; padding:0 16px 0 12px; border-radius:20px;
               color:var(--primary-color); font-size:14px; font-weight:500; --mdc-icon-size:20px }
      .close:hover, .clips:hover, button:focus-visible { background:color-mix(in srgb, currentColor 10%, transparent); outline:none }
      eufy-live-card { --eufy-live-radius:0; --eufy-live-max-height:calc(100dvh - 104px) }
      [hidden] { display:none }
    </style>
    <div class="shade">
      <section role="dialog" aria-modal="true">
        <header>
          <button type="button" class="close" aria-label="Close"><ha-icon icon="mdi:close"></ha-icon></button>
          <h2></h2>
          <button type="button" class="clips" hidden><ha-icon icon="mdi:filmstrip-box-multiple"></ha-icon>Recordings</button>
        </header>
      </section>
    </div>`;
  const shade = host.shadowRoot.querySelector('.shade');
  host.shadowRoot.querySelector('h2').textContent = title || home.hass.states[entity]?.attributes.friendly_name || entity;
  const card = document.createElement('eufy-live-card');
  card.setConfig({ entity, pause_after });
  card.hass = home.hass;
  host.shadowRoot.querySelector('section').append(card);
  shade.addEventListener('click', event => { if (event.target === shade) closeLive(); });
  host.shadowRoot.querySelector('.close').onclick = closeLive;
  const clips = host.shadowRoot.querySelector('.clips');
  siteLoaded.then(() => {
    const serial = serialOf(entity);
    clips.hidden = !serial || !site.clips_path;
    clips.onclick = () => openClips(serial);
  });
  const key = event => { if (event.key === 'Escape') closeLive(); };
  window.addEventListener('keydown', key);
  // Leaving the dashboard by any route closes the pop-up with it.
  window.addEventListener('popstate', closeLive);
  window.addEventListener('location-changed', closeLive);
  // A reconnect needs the entity's current access token, which Home Assistant renews every few minutes.
  const refresh = setInterval(() => { card.hass = home.hass; }, 2000);
  popup = { host, key, refresh, card };
  document.body.append(host);
  host.shadowRoot.querySelector('.close').focus();
}

window.addEventListener('ll-custom', event => {
  if (event.detail?.eufy_live) openLive(event.detail.eufy_live);
});

// Home Assistant's own detail window cannot show these streams, yet it reads them for as long as it is
// open, which keeps a battery camera awake behind a black picture. A tap that would open it for one of
// the listed cameras opens the pop-up instead.
window.addEventListener('hass-more-info', event => {
  const camera = cameraOf(event.detail?.entityId);
  if (!camera) return;
  event.stopImmediatePropagation();
  openLive(camera);
}, true);

// ---------------------------------------------------------------------------------------------------
// Between live and recordings. Eufy Clips is embedded on its own dashboard and talks over postMessage:
// it asks which cameras can be shown live and gets a Live button for each, and it accepts the camera
// whose recordings to show, which is how "Recordings" on a live view lands on the right camera.

let clipsWindow;
let wantedInClips;

function openClips(serial) {
  const path = site.clips_path;
  if (!path) return;
  closeLive();
  wantedInClips = serial;
  if (location.pathname.startsWith(path)) {
    // Already there (the live view was opened from Clips): the page is loaded, so tell it directly.
    clipsWindow?.postMessage({ type: 'eufy-clips:show', serial }, '*');
    wantedInClips = undefined;
    return;
  }
  history.pushState(null, '', path);
  window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
}

window.addEventListener('message', event => {
  const type = event.data?.type;
  if (type === 'eufy-clips:hello') {
    clipsWindow = event.source;
    siteLoaded.then(() => {
      const live = Object.fromEntries(Object.entries(site.cameras).map(([serial, camera]) => [serial, camera.title]));
      event.source?.postMessage({ type: 'eufy-clips:host', live, show: wantedInClips }, '*');
      wantedInClips = undefined;
    });
  } else if (type === 'eufy-clips:live' && site.cameras[event.data.serial]) {
    clipsWindow = event.source;
    openLive(site.cameras[event.data.serial]);
  }
});
window.eufyLive = { open: openLive, close: closeLive, clips: openClips, get card() { return popup?.card; } };
