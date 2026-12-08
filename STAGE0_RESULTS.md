# Stage 0 Results

**Decision: Use Option B (`call.html` pinned owner tab)**

## Observations (Chrome on Windows)
1. **`getUserMedia` in Side Panel:** Camera and microphone permission and local preview worked inside the Side Panel (`640x480 @ 30fps`).
2. **Side Panel survival during native fullscreen:** Failed — entering native fullscreen on a YouTube video caused the Side Panel's `Alive counter` to reset to `0s`, meaning the Side Panel unloads/resets and cannot hold a long-lived WebSocket or WebRTC call.
3. **Document PiP from Side Panel:** Failed — `documentPictureInPicture.requestWindow()` opened and immediately closed in the same second (`pagehide` fired instantaneously).
4. **Option B (`call.html` pinned tab):** Passed — opening `call.html` as a pinned extension tab kept the call/camera page alive and working across YouTube fullscreen.

## Architecture Choice Going Forward
- **Owner page:** `extension/call.html` + `extension/call.js` (opened automatically as a background pinned tab) owns the WebSocket connection, room state, chat state, and (in Stage 3–4) WebRTC `MediaStream`s and PiP.
- **Side Panel:** `extension/sidepanel.html` + `extension/sidepanel.js` acts as a lightweight UI client for room controls, tab binding, and chat, hydrating state from `call.js` whenever reopened.
- **Note for Stage 4 / Edge:** Verify whether Document PiP vs standard Video PiP from `call.html` stays on top of fullscreen reliably across both Chrome and Edge, and use standard Video PiP (`video.requestPictureInPicture()`) of the partner's video as the fallback if needed.
