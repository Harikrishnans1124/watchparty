# Watch Party Extension — Agent-Ready Project Plan (v2.1)

A private, 1-on-1 Chrome/Edge extension (Manifest V3) that lets two people watch YouTube and plain HTML5 video sites in sync, chat, and see each other's webcams. Webcams go peer-to-peer (WebRTC); only tiny sync/chat/signaling messages go through a small WebSocket server.

> **Instructions for the coding agent (read first)**
> 1. Build ONE stage at a time. Do not start the next stage until the human says the current stage passed testing.
> 2. Follow the architecture (Section 3), message protocol (Section 5), and folder structure (Section 9) exactly. If something must change, say so and explain why instead of silently deviating.
> 3. Do not invent features outside the current stage.
> 4. The humans will test on two real laptops. Add `console.log` debugging behind a `DEBUG` flag in every file so failures can be diagnosed from DevTools.
> 5. If a browser behaviour is uncertain (see Section 11), implement the simplest version and report what you assumed.

---

## 1. v1 Scope

**In scope (v1)**
- Sync of play / pause / seek / playback speed on **YouTube** and **plain HTML5 `<video>` sites** (including videos inside iframes).
- Rooms with a 6-character code, max 2 people.
- Live text chat, emoji reactions, system notices.
- 1-on-1 webcam + mic call (WebRTC).
- Buffering sync, "Sync Episode" URL push, manual "Resync Now".
- Floating webcams over fullscreen video (Document Picture-in-Picture).

**Out of scope for v1 (stretch goals later)**
- DRM platforms (Netflix, Prime Video, Hotstar, Disney+). They use protected players and often reject direct `currentTime` control. Revisit only after v1 works.
- More than 2 people, accounts/login, watchlists, sound effects, Chrome Web Store publishing.

**Defaults chosen (change any of these before building if you disagree)**
- Backend: Node.js + `ws`.
- Control: **both people** can play/pause/seek/change speed/change episode.
- Episode sync: partner sees a **"Join Episode" button** (no auto-opening tabs).

---

## 2. Features

### A. Sync Engine
- `content.js` finds the main `<video>` in every frame (`all_frames: true`) and re-detects it with a `MutationObserver` (SPA navigation, player re-creation).
- **Tab & frame binding:** Sync is strictly bound to one active `(tabId, frameId)` at a time (auto-bound to the active tab on Create/Join, with a **"Bind This Tab"** button in the Side Panel to switch). Videos playing in other background tabs are ignored.
- Local events (`play`, `pause`, `seeked`, `ratechange`) are sent to the other person; remote events are applied to the local video.
- **Echo-loop protection:** while applying a remote command, set `isRemoteSync = true` and ignore the local events it triggers (clear the flag after the events fire, ~300 ms or on the next `seeked`/`play`/`pause`).
- **Latency compensation:** when applying a remote `play`, `seek`, or `snapshot`, add the estimated one-way delay to the target time (see Section 6).
- **Buffering sync:** on `waiting`, tell the partner; partner pauses and shows "Waiting for [Name] to buffer…". On `playing`/`canplay`, tell the partner; when nobody is buffering, resume only if the room state is `playing`.
- **Drift correction:** periodic `sync_tick` pulses keep both players smoothly aligned (see Section 6).
- **Ads (YouTube):** detect ads (`.ad-showing` on `#movie_player`) and ignore/suppress sync events while an ad plays; after the ad ends, run a Resync.
- **Autoplay blocked:** if a remote `play()` is rejected, show a "Click to start playback" banner in the page or side panel instead of failing silently.

### B. Call
- WebRTC peer-to-peer webcam + mic (`echoCancellation`, `noiseSuppression` on).
- Webcam capped at about **320×240 @ 15 fps** (video bandwidth is shared with the movie).
- Mic mute, camera on/off, partner volume slider (independent of movie volume).
- **Two viewing modes:** Theater Dock (cams stacked in side panel) and Pop Out Cams (Document PiP window over fullscreen).

### C. Chat and Reactions
- Text chat and emoji in the side panel.
- Reactions (😂 ❤️ 😱 🔥) float over the video, injected by `content.js` as an overlay. The overlay **must mount inside `document.fullscreenElement || document.body` of the active video's own frame** (using a Shadow DOM or isolated container) so reactions remain visible even when a third-party iframe goes native fullscreen.
- System notices: "Riya paused at 14:22", "Partner joined", "Partner reconnected".

### D. Episode / URL Sync
- "Sync Episode" sends the bound tab's URL; partner gets a **Join Episode** button that navigates their bound tab to it.
- "Resync Now" asks the room for current state and applies it.

---

## 3. Architecture (fixed unless Stage 0 says otherwise)

### Key principle
One long-lived **"owner page"** holds the WebSocket and the WebRTC connection. Everything else is a thin client of it.

- **Owner page (default: the Side Panel page, `sidepanel.js`).** Owns: WebSocket connection, WebRTC `RTCPeerConnection`, local/remote `MediaStream`s, chat state, room state, and editable Server URL setting (stored in `chrome.storage.local`). Also renders webcam `<video>` elements and opens the Document PiP window (PiP needs a user click in a visible document).
- **`background.js` (MV3 service worker).** ONLY: open side panel on icon click, track the single bound `(tabId, frameId)` for the active video, and route messages strictly between that bound frame and the owner page. **Never hold the WebSocket here**: service workers are killed after ~30 s idle.
- **`content.js` (every frame).** Finds `<video>`, reports its presence/dimensions so `background.js` can lock onto the winning `frameId`, reports local events, applies remote commands, and renders reaction overlays/banners.
- **Server.** Rooms + relay + signaling + dynamic `iceServers` distribution only. No media passes through it.

### Why not an offscreen document?
Media streams cannot be passed through extension messaging, and Document PiP needs a visible document with a user gesture. So the page that owns WebRTC must also be the page that shows the video elements. Hence the Side Panel (Option A) or a dedicated extension tab (Option B).

### Stage 0 decides A vs B
- **Option A (default):** Side Panel owns everything.
- **Option B (fallback):** if the Side Panel cannot get camera/mic permission, or gets unloaded when the video goes fullscreen, move the owner role to a dedicated extension page opened in a pinned tab (`call.html`). The Side Panel becomes a chat/controls UI only, and Pop Out Cams is opened from `call.html`.

---

## 4. Stage 0 — Spike (do this before anything else, ~1 hour)

A throwaway mini-extension (separate folder `spike/`) with a Side Panel and two buttons. Goal: answer these questions on a real laptop, and report results.

| # | Question | How to test |
|---|---|---|
| 1 | Can `getUserMedia({video:true,audio:true})` work in the Side Panel? | Click a button; does the permission prompt appear and does the cam show? If not, try granting it once from an extension tab page, then retry in the panel. |
| 2 | Does the Side Panel and its JS state survive when a YouTube video goes native fullscreen? | Start cam in panel, fullscreen the video, exit, check if the stream and a running counter are still alive. |
| 3 | Does Document PiP (`documentPictureInPicture.requestWindow`) open from the panel and stay on top of native fullscreen video? | Click "Pop Out" with the cam showing, then fullscreen the YouTube tab. |
| 4 | Does it all still work in Edge (if either person uses Edge)? | Repeat 1–3. |

**Output of Stage 0:** a short `STAGE0_RESULTS.md` stating which of Option A / Option B to use, plus any workaround found. Then the plan below is built on that choice.

---

## 5. Message Protocol

All messages are JSON over WebSocket: `{ "type": "...", ...fields }`. The server stamps `from` (peer id) and relays to the other peer.

### Client → Server
| type | fields | meaning |
|---|---|---|
| `create_room` | `name` | Create room, become host. Server replies `room_created`. |
| `join_room` | `code`, `name` | Join existing room. Server replies `room_joined` or `error`. |
| `ping` | `t0` | Clock/latency probe. |
| `state_update` | `kind` (`play`/`pause`/`seek`/`rate`), `time`, `playing`, `rate` | A playback change from this peer (server assigns `seq`). |
| `sync_tick` | `time`, `playing`, `rate` | Periodic heartbeat sent every ~3 s while playing for drift correction. |
| `buffering` | `isBuffering`, `time` | This peer started/stopped buffering. |
| `resync_request` | — | Ask server/partner for current state. |
| `sync_episode` | `url`, `title` | Push bound tab's URL to partner. |
| `chat` | `text` | Chat message. |
| `reaction` | `emoji` | Floating reaction. |
| `rtc_offer` / `rtc_answer` | `sdp` | WebRTC handshake. |
| `rtc_ice` | `candidate` | ICE candidate. |
| `leave` | — | Leaving room. |

### Server → Client
| type | fields | meaning |
|---|---|---|
| `room_created` | `code`, `peerId`, `iceServers` | Room ready; includes STUN/TURN config from server env. |
| `room_joined` | `peerId`, `partnerName`, `snapshot`, `iceServers` | Joined; includes latest room state and STUN/TURN config. |
| `peer_joined` / `peer_left` | `name` | Partner presence. |
| `pong` | `t0` | Reply to `ping` (client computes RTT using its own `t0`). |
| `snapshot` | `time`, `playing`, `rate`, `url`, `seq`, `elapsedMs` | Current room state (`elapsedMs` = ms elapsed since last update, computed on server to avoid clock skew). |
| `state_update` (relayed) | `from`, `seq`, `kind`, `time`, `playing`, `rate` | Relayed playback change with server-assigned `seq`. |
| other relayed messages | same fields + `from` | `sync_tick`, `buffering`, `sync_episode`, `chat`, `reaction`, `rtc_*`. |
| `error` | `code`, `message` | e.g. `ROOM_NOT_FOUND`, `ROOM_FULL`. |

The server keeps the **latest snapshot per room** (updated from `state_update` and `sync_tick`) so a late joiner or reconnecting peer can catch up.

---

## 6. Sync Algorithm Details

- **Conflict rule:** every `state_update` gets a monotonically increasing `seq` assigned **strictly by the server** per room. Last write wins by `seq`. A client ignores incoming `state_update` or `snapshot` messages older than the last `seq` it applied.
- **Latency estimation:** every ~5 s each client sends `ping(t0)`; on `pong`, `RTT = Date.now() - t0`; one-way latency ≈ `RTT / 2`. Keep a rolling median of the last 5 samples.
- **Zero clock-skew math:** clients never compare their local `Date.now()` against another machine's timestamp.
  - On `state_update` (`play`/`seek`): if playing, target time = `time + latencySec * rate`.
  - On `snapshot`: if playing, target time = `time + ((elapsedMs / 1000) + latencySec) * rate`.
- **Smooth drift correction (driven by `sync_tick` every ~3 s while playing):**
  - Target time = `tick.time + latencySec * tick.rate`; `drift = localTime - targetTime`.
  - `|drift| < 0.3 s` → do nothing.
  - `0.3 s ≤ |drift| < 2 s` → adjust `playbackRate` to `userRate * 1.05` (behind) or `userRate * 0.95` (ahead) until `|drift| < 0.15 s`, then restore `userRate`.
  - `|drift| ≥ 2 s` → hard seek.
- **Reconnect:** WebSocket auto-reconnects with backoff (1 s, 2 s, 4 s, max 10 s). On reconnect, re-join with the same room code and apply the returned `snapshot`.

---

## 7. WebRTC Details

- Signaling goes over the same WebSocket (`rtc_offer`, `rtc_answer`, `rtc_ice`). The **host** creates the offer when the partner joins.
- **`iceServers` from server:** Google STUN plus a free-tier TURN (Metered or Cloudflare) are configured via environment variables on `server.js` and delivered to clients inside `room_created` / `room_joined`. That way, rotating TURN credentials never requires re-zipping the extension.
- Handle `iceconnectionstatechange`: on `failed`, try an ICE restart; on `disconnected` for more than ~10 s, show a "Reconnecting call…" status.
- Always add the local tracks before creating the offer; use `ontrack` to attach the remote stream to the partner `<video>`.
- Camera and mic are optional: if permission is denied, the room (sync + chat) must still work.

---

## 8. Server Spec (`server/server.js`)

- Node.js + `ws`. Small and boring.
- Config via env: `PORT`, `ICE_SERVERS_JSON` (optional JSON array of STUN/TURN objects; defaults to Google STUN if unset).
- Room codes: 6 characters from an unambiguous set (no `0/O/1/I`), generated with `crypto.randomInt`, e.g. `K9X4P2`. Regenerate on collision.
- Max **2 peers per room**; third join gets `ROOM_FULL`.
- Heartbeat: server pings every 30 s; terminate sockets that don't answer. Delete a room after being empty for 10 minutes.
- Validate every incoming message (valid JSON, known `type`, size limit ~16 KB). Never trust `from` or `seq` from the client.
- Health endpoint `GET /` returns `ok` (useful for hosting).
- **Hosting:** Render free tier works but sleeps after inactivity, so the first connect can take 30–60 s (the extension should show "Waking up server…" and retry). Alternative: Cloudflare Workers + Durable Objects. Verify current free-tier terms before choosing.

---

## 9. Folder Structure

```text
watch-party/
├── spike/                      # Stage 0 throwaway tests
├── server/
│   ├── package.json
│   └── server.js               # rooms, relay, snapshots, signaling, heartbeat, ICE config
└── extension/                  # Chrome/Edge MV3
    ├── manifest.json
    ├── config.js               # DEFAULT_SERVER_URL, DEBUG flag
    ├── background.js           # side panel opening + bound (tabId, frameId) routing only
    ├── content.js              # find <video>, local events, apply remote, fullscreen overlays
    ├── sidepanel.html          # Room join, cams, controls, chat, server URL setting
    ├── sidepanel.css           # dark theater styling
    ├── sidepanel.js            # owner page: WebSocket, WebRTC, state, Doc PiP
    └── call.html / call.js     # ONLY if Stage 0 picks Option B
```

### Manifest essentials
```json
{
  "manifest_version": 3,
  "name": "Watch Party",
  "version": "0.1.0",
  "permissions": ["sidePanel", "tabs", "scripting", "storage", "activeTab"],
  "host_permissions": ["<all_urls>"],
  "background": { "service_worker": "background.js" },
  "side_panel": { "default_path": "sidepanel.html" },
  "action": { "default_title": "Watch Party" },
  "content_scripts": [{
    "matches": ["<all_urls>"],
    "js": ["config.js", "content.js"],
    "all_frames": true,
    "run_at": "document_idle"
  }]
}
```
(`host_permissions` are broad because the extension must work on arbitrary video sites. That is fine for a private, unpacked extension. The server `wss://` URL is called from the side panel, so no extra host permission is needed for it.)

---

## 10. Invite and Join Flow

**One-time setup:** zip `extension/`, send it, partner unzips → `chrome://extensions` → Developer Mode → **Load unpacked**. (Chrome may show a "disable developer mode extensions" warning at startup; it is harmless.) Because the Server URL is editable in the Side Panel settings (saved in `chrome.storage.local`) and TURN credentials come from the server, you rarely need to re-send the zip.

**Each session:**
1. Open the video, click the extension icon → Side Panel opens and binds to the active tab.
2. Click **Create Room** → 6-char code + **Copy Invite** (code, plus the current URL).
3. Send it over WhatsApp/Instagram/Discord.
4. Partner opens the extension, enters the code, clicks **Join** → webcam/chat connect → **Join Episode** button opens the same URL in her bound tab.
5. When both videos are loaded, either person hits Play.

---

## 11. Known Risks (watch for these during testing)

1. **Side Panel + camera permission** and **fullscreen behaviour** (decided in Stage 0).
2. **Document PiP over native fullscreen** (decided in Stage 0). Fallback: injecting WebRTC streams across documents into `content.js` is not possible, so if PiP fails, fall back to regular Picture-in-Picture of the remote cam video or keep the side panel visible with a non-fullscreen "theater" layout.
3. **YouTube ads** swapping the video source.
4. **Autoplay policy** blocking remote `play()`.
5. **Multiple `<video>` elements** on a page (previews, ads). Pick the largest visible, playing/longest-duration video; allow manual re-pick.
6. **Strict networks:** college Wi-Fi may block direct P2P; TURN is required.
7. **Free hosting cold starts** and TURN free limits.

---

## 12. Build Stages and Acceptance Tests

Each stage ends with a test the humans run on two real laptops. Do not proceed until it passes.

### Stage 0: Spike
Done when `STAGE0_RESULTS.md` picks Option A or B.

### Stage 1: Rooms, Chat, Core Sync (MVP)
- Server: rooms, join/leave, `snapshot` (with `elapsedMs`), `ping/pong`, `sync_tick`, heartbeat, room-full handling.
- Side Panel: Create/Join Room, chat, system notices, connection status, Bind This Tab button, editable Server URL.
- `background.js`: strict `(tabId, frameId)` binding and routing.
- `content.js`: find video (iframes + MutationObserver), send/apply play/pause/seek/rate, echo-loop lock, latency compensation, smooth drift correction, YouTube ad suppression.
- **Test:** both watch the same YouTube video; pausing, seeking, speed changes mirror within ~1 s both ways; no pause/play loops; playing a video in another background tab does NOT hijack the room; chat works; refreshing one tab and rejoining restores state.

### Stage 2: Buffering, Episode Sync, Resync
- Buffering pause/resume with "Waiting for [Name]…" status.
- "Sync Episode" → partner "Join Episode" button. "Resync Now" button.
- **Test:** throttle one laptop's network in DevTools; the other waits then resumes together. Switching to the next video and pressing Sync Episode works.

### Stage 3: WebRTC Call
- Camera/mic capture (capped quality), offer/answer/ICE over the WebSocket, dynamic STUN+TURN from server, mute/camera toggle, partner volume, reconnect handling.
- **Test:** call connects on same Wi-Fi AND with one laptop on a phone hotspot; closing the camera or denying permission doesn't break sync/chat; call survives "next episode" page reloads.

### Stage 4: Fullscreen Polish and Deploy
- "Pop Out Cams" via Document PiP (or the Stage 0 fallback), floating reactions overlay mounted in `document.fullscreenElement || document.body` of the active video frame, deploy server to the chosen host, set `SERVER_URL`.
- **Test:** fullscreen a video (including an iframe player), cams float over it; reactions appear in fullscreen; works from two different networks using the deployed server.

---

## 13. Open Questions for the Humans (answer anytime, defaults above)
1. Node.js backend OK? (default: yes)
2. Both people control playback? (default: yes)
3. "Join Episode" button instead of auto-navigate? (default: yes)
4. Anything to add: theme colours, a shared queue, chat sounds? (default: not in v1)