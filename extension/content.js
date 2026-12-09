(() => {
  if (typeof globalThis.__WATCH_PARTY_CLEANUP__ === 'function') {
    globalThis.__WATCH_PARTY_CLEANUP__();
  }

  const DEBUG = Boolean(globalThis.WATCH_PARTY_CONFIG?.DEBUG);
  const SYNC_TICK_INTERVAL_MS = 3000;
  const DRIFT_IGNORE_SEC = 0.3;
  const DRIFT_STOP_SEC = 0.15;
  const DRIFT_HARD_SEEK_SEC = 2.0;
  const BUFFERING_DEBOUNCE_MS = 350;

  function log(...args) {
    if (DEBUG) {
      console.log('[WatchParty][content]', ...args);
    }
  }

  function isContextValid() {
    return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
  }

  function safeSend(msg) {
    if (!isContextValid()) {
      cleanup();
      return;
    }
    chrome.runtime.sendMessage(msg).catch(() => {});
  }

  let activeVideo = null;
  let userRate = 1;
  let driftMode = 'none'; // 'none' | 'catchup' | 'slowdown'
  let remoteApplyingUntil = 0;
  let pendingRemoteSeek = false;
  let seekGuardTimer = null;
  let suppressRateUntil = 0;
  let expectedProgrammaticRate = 1;
  let isSeekingLocally = false;
  let playPauseTimer = null;
  let seekEmitTimer = null;
  let rescanTimer = null;
  let wasAdPlaying = false;
  let lastReportedSignature = '';
  let sentFreshLoad = false;
  let autoplayBanner = null;
  let bufferingBanner = null;
  let bufferingBannerText = '';
  let reactionHost = null;
  let reactionLayer = null;
  let waitingActive = false;
  let localBuffering = false;
  let bufferingDebounceTimer = null;
  let deferredRemoteState = null;
  let destroyed = false;

  const videoListeners = [];

  function isYouTube() {
    return location.hostname === 'youtube.com' || location.hostname.endsWith('.youtube.com');
  }

  function isYouTubeAdPlaying() {
    if (!isYouTube()) return false;
    const player = document.getElementById('movie_player');
    if (!player) return false;
    return player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  }

  function setVideoRateProgrammatically(newRate) {
    if (!activeVideo) return;
    if (Math.abs(activeVideo.playbackRate - newRate) <= 0.001) return;
    expectedProgrammaticRate = newRate;
    suppressRateUntil = Date.now() + 300;
    activeVideo.playbackRate = newRate;
  }

  function clearDriftCorrection() {
    if (driftMode !== 'none') {
      driftMode = 'none';
      setVideoRateProgrammatically(userRate);
    }
  }

  function isRemoteSuppressed() {
    return pendingRemoteSeek || Date.now() < remoteApplyingUntil;
  }

  function getOverlayMountTarget() {
    const fsEl = document.fullscreenElement;
    return fsEl && fsEl.tagName !== 'VIDEO' ? fsEl : document.body;
  }

  function removeAutoplayBanner() {
    if (autoplayBanner) {
      autoplayBanner.remove();
      autoplayBanner = null;
    }
  }

  function showAutoplayBanner() {
    removeAutoplayBanner();
    const mountTarget = getOverlayMountTarget();
    if (!mountTarget) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Watch Party: Click to start playback';
    btn.style.cssText = [
      'position: fixed',
      'top: 16px',
      'left: 50%',
      'transform: translateX(-50%)',
      'z-index: 2147483647',
      'padding: 10px 18px',
      'border: 1px solid rgba(255,255,255,0.25)',
      'border-radius: 999px',
      'background: rgba(17, 24, 39, 0.92)',
      'color: #fff',
      'font: 600 13px/1.2 system-ui, sans-serif',
      'cursor: pointer',
      'box-shadow: 0 8px 24px rgba(0,0,0,0.45)',
    ].join(';');

    btn.addEventListener('click', () => {
      if (activeVideo) {
        remoteApplyingUntil = Date.now() + 500;
        activeVideo.play().catch((e) => log('Manual play from banner failed:', e?.message));
      }
      removeAutoplayBanner();
    });

    mountTarget.appendChild(btn);
    autoplayBanner = btn;
  }

  function removeBufferingBanner() {
    bufferingBannerText = '';
    if (bufferingBanner) {
      bufferingBanner.remove();
      bufferingBanner = null;
    }
  }

  function showBufferingBanner(text) {
    if (!text) {
      removeBufferingBanner();
      return;
    }
    bufferingBannerText = text;
    const mountTarget = getOverlayMountTarget();
    if (!mountTarget) return;

    if (!bufferingBanner) {
      const pill = document.createElement('div');
      pill.style.cssText = [
        'position: fixed',
        'top: 16px',
        'left: 50%',
        'transform: translateX(-50%)',
        'z-index: 2147483647',
        'padding: 8px 16px',
        'border: 1px solid rgba(245, 158, 11, 0.5)',
        'border-radius: 999px',
        'background: rgba(17, 24, 39, 0.92)',
        'color: #fde68a',
        'font: 600 13px/1.2 system-ui, sans-serif',
        'box-shadow: 0 8px 24px rgba(0,0,0,0.45)',
        'pointer-events: none',
      ].join(';');
      bufferingBanner = pill;
    }
    bufferingBanner.textContent = `Watch Party: ${text}`;
    if (bufferingBanner.parentNode !== mountTarget) {
      mountTarget.appendChild(bufferingBanner);
    }
  }

  function removeReactionOverlay() {
    if (reactionHost) {
      reactionHost.remove();
      reactionHost = null;
      reactionLayer = null;
    }
  }

  function ensureReactionOverlay() {
    const mountTarget = getOverlayMountTarget();
    if (!mountTarget) return null;

    if (!reactionHost) {
      const host = document.createElement('div');
      host.setAttribute('data-watch-party-overlay', 'true');
      host.style.cssText = [
        'position: fixed',
        'inset: 0',
        'pointer-events: none',
        'z-index: 2147483647',
        'overflow: hidden',
      ].join(';');

      const root = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;
      const style = document.createElement('style');
      style.textContent = `
        @keyframes wp-float-up {
          0% {
            opacity: 0;
            transform: translateY(16px) scale(0.7);
          }
          15% {
            opacity: 1;
            transform: translateY(-20px) scale(1.1);
          }
          80% {
            opacity: 0.95;
            transform: translateY(-210px) scale(1);
          }
          100% {
            opacity: 0;
            transform: translateY(-280px) scale(0.92);
          }
        }
        .wp-layer {
          position: relative;
          width: 100%;
          height: 100%;
          pointer-events: none;
        }
        .wp-reaction {
          position: absolute;
          bottom: 54px;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 2px;
          animation: wp-float-up 2.3s cubic-bezier(0.22, 1, 0.36, 1) forwards;
          will-change: transform, opacity;
          user-select: none;
        }
        .wp-emoji {
          font-size: 36px;
          line-height: 1;
          filter: drop-shadow(0 4px 10px rgba(0, 0, 0, 0.55));
        }
        .wp-sender {
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(15, 17, 23, 0.78);
          border: 1px solid rgba(255, 255, 255, 0.16);
          color: #f8fafc;
          font: 600 11px/1.2 system-ui, sans-serif;
          white-space: nowrap;
        }
      `;
      const layer = document.createElement('div');
      layer.className = 'wp-layer';

      root.appendChild(style);
      root.appendChild(layer);
      reactionHost = host;
      reactionLayer = layer;
    }

    if (reactionHost.parentNode !== mountTarget) {
      mountTarget.appendChild(reactionHost);
    }
    return reactionLayer;
  }

  function showFloatingReaction(emoji, sender) {
    if (!emoji || destroyed) return;
    const layer = ensureReactionOverlay();
    if (!layer) return;

    while (layer.childElementCount >= 25) {
      layer.removeChild(layer.firstElementChild);
    }

    const item = document.createElement('div');
    item.className = 'wp-reaction';
    const rightPct = 6 + Math.round(Math.random() * 22);
    item.style.right = `${rightPct}%`;

    const emojiEl = document.createElement('span');
    emojiEl.className = 'wp-emoji';
    emojiEl.textContent = emoji;
    item.appendChild(emojiEl);

    if (sender) {
      const senderEl = document.createElement('span');
      senderEl.className = 'wp-sender';
      senderEl.textContent = sender;
      item.appendChild(senderEl);
    }

    let removed = false;
    const removeNode = () => {
      if (removed) return;
      removed = true;
      item.remove();
    };
    item.addEventListener('animationend', removeNode);
    setTimeout(removeNode, 2600);

    layer.appendChild(item);
    log('Displayed floating reaction:', { emoji, sender });
  }

  function clearLocalBuffering(emitStop = true) {
    waitingActive = false;
    clearTimeout(bufferingDebounceTimer);
    bufferingDebounceTimer = null;
    if (!localBuffering) return;
    localBuffering = false;
    const currentTime = activeVideo ? activeVideo.currentTime || 0 : 0;
    log('Local buffering ended at', currentTime.toFixed(2));
    if (emitStop) {
      safeSend({
        target: 'background',
        type: 'local_buffering',
        isBuffering: false,
        time: currentTime,
      });
    }
  }

  function collectVideos() {
    const direct = Array.from(document.querySelectorAll('video'));
    if (direct.length > 0) return direct;

    // Shallow open Shadow DOM fallback when no light-DOM <video> is found
    const found = [];
    const stack = [document.documentElement];
    let visited = 0;
    while (stack.length > 0 && visited < 1500) {
      const node = stack.pop();
      if (!node) continue;
      visited += 1;
      if (node.shadowRoot) {
        found.push(...node.shadowRoot.querySelectorAll('video'));
        if (found.length > 0) break;
      }
      if (node.children) {
        for (let i = 0; i < node.children.length; i += 1) {
          stack.push(node.children[i]);
        }
      }
    }
    return found;
  }

  function isPreviewVideo(video) {
    return Boolean(video.closest('#video-preview, ytd-video-preview, ytm-video-preview-renderer'));
  }

  function pickBestVideo() {
    if (isYouTube()) {
      const ytMain = document.querySelector('#movie_player video.html5-main-video');
      if (ytMain) {
        const r = ytMain.getBoundingClientRect();
        if (r.width >= 100 && r.height >= 60) {
          return ytMain;
        }
      }
    }

    const videos = collectVideos();
    let best = null;
    let bestScore = -1;

    for (const v of videos) {
      if (isPreviewVideo(v)) continue;
      const style = getComputedStyle(v);
      if (style.display === 'none' || style.visibility === 'hidden') continue;

      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (rect.width < 100 || rect.height < 60) continue;

      const playingBoost = !v.paused ? 1e7 : 0;
      const durationBoost = Number.isFinite(v.duration) ? Math.min(v.duration, 10000) * 10 : 0;
      const score = playingBoost + Math.min(area, 1e6) + durationBoost;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }

    return best;
  }

  function emitLocalEvent(kind) {
    if (!activeVideo || isYouTubeAdPlaying()) return;
    const payload = {
      target: 'background',
      type: 'local_video_event',
      kind,
      time: activeVideo.currentTime || 0,
      playing: !activeVideo.paused,
      rate: userRate,
    };
    log('Emitting local_video_event:', payload);
    safeSend(payload);
  }

  function detachVideoListeners() {
    for (const [el, eventName, handler] of videoListeners) {
      el.removeEventListener(eventName, handler);
    }
    videoListeners.length = 0;
  }

  function attachVideoListeners(video) {
    detachVideoListeners();
    if (!video) return;

    const add = (eventName, handler) => {
      video.addEventListener(eventName, handler);
      videoListeners.push([video, eventName, handler]);
    };

    add('seeking', () => {
      if (isRemoteSuppressed() || isYouTubeAdPlaying()) return;
      isSeekingLocally = true;
      clearTimeout(playPauseTimer);
    });

    add('seeked', () => {
      if (video.readyState >= 3 && !isYouTubeAdPlaying()) {
        clearLocalBuffering(true);
      }
      if (pendingRemoteSeek) {
        pendingRemoteSeek = false;
        clearTimeout(seekGuardTimer);
        remoteApplyingUntil = Math.max(remoteApplyingUntil, Date.now() + 350);
        log('Remote seek settled at', video.currentTime.toFixed(2));
        return;
      }

      if (Date.now() < remoteApplyingUntil || isYouTubeAdPlaying()) {
        isSeekingLocally = false;
        return;
      }

      isSeekingLocally = false;
      clearTimeout(playPauseTimer);
      clearTimeout(seekEmitTimer);
      seekEmitTimer = setTimeout(() => {
        emitLocalEvent('seek');
      }, 80);
    });

    add('play', () => {
      removeAutoplayBanner();
      reportVideoPresence(true);
      if (isRemoteSuppressed() || isYouTubeAdPlaying()) return;
      if (isSeekingLocally) return;

      clearTimeout(playPauseTimer);
      playPauseTimer = setTimeout(() => {
        if (!video.seeking && !isSeekingLocally) {
          emitLocalEvent('play');
        }
      }, 110);
    });

    add('playing', () => {
      if (!isYouTubeAdPlaying()) {
        clearLocalBuffering(true);
      }
    });

    add('canplay', () => {
      if (!isYouTubeAdPlaying() && !video.seeking) {
        clearLocalBuffering(true);
      }
    });

    add('waiting', () => {
      if (isYouTubeAdPlaying() || video.paused) return;
      waitingActive = true;
      if (localBuffering || bufferingDebounceTimer) return;
      bufferingDebounceTimer = setTimeout(() => {
        bufferingDebounceTimer = null;
        if (
          destroyed ||
          activeVideo !== video ||
          !waitingActive ||
          video.paused ||
          isYouTubeAdPlaying() ||
          localBuffering
        ) {
          return;
        }
        localBuffering = true;
        const time = video.currentTime || 0;
        log('Local buffering started at', time.toFixed(2));
        safeSend({
          target: 'background',
          type: 'local_buffering',
          isBuffering: true,
          time,
        });
      }, BUFFERING_DEBOUNCE_MS);
    });

    add('pause', () => {
      if (!isYouTubeAdPlaying()) {
        clearLocalBuffering(true);
      }
      reportVideoPresence(true);
      if (isRemoteSuppressed() || isYouTubeAdPlaying()) return;
      if (video.seeking || isSeekingLocally) return;

      clearDriftCorrection();
      clearTimeout(playPauseTimer);
      playPauseTimer = setTimeout(() => {
        if (!video.seeking && !isSeekingLocally && video.paused) {
          emitLocalEvent('pause');
        }
      }, 120);
    });

    add('ended', () => {
      clearLocalBuffering(true);
    });

    add('emptied', () => {
      clearLocalBuffering(true);
    });

    add('ratechange', () => {
      if (isYouTubeAdPlaying()) return;
      if (
        Date.now() < suppressRateUntil &&
        Math.abs(video.playbackRate - expectedProgrammaticRate) < 0.01
      ) {
        return;
      }
      if (pendingRemoteSeek || Date.now() < remoteApplyingUntil) return;

      driftMode = 'none';
      userRate = video.playbackRate || 1;
      emitLocalEvent('rate');
    });

    add('loadedmetadata', () => {
      userRate = video.playbackRate || 1;
      reportVideoPresence(true);
      if (deferredRemoteState && activeVideo === video) {
        const pending = deferredRemoteState;
        deferredRemoteState = null;
        if (Date.now() <= pending.expiresAt) {
          const elapsedSec = pending.msg.playing
            ? ((Date.now() - pending.receivedAt) / 1000) * (pending.msg.rate || 1)
            : 0;
          const adjustedMsg = {
            ...pending.msg,
            targetTime:
              typeof pending.msg.targetTime === 'number'
                ? pending.msg.targetTime + elapsedSec
                : undefined,
          };
          log('Applying deferred remote state after loadedmetadata:', adjustedMsg);
          applyRemoteState(adjustedMsg).catch((err) =>
            log('Deferred applyRemoteState failed:', err?.message),
          );
        }
      }
    });
  }

  function reportVideoPresence(force = false) {
    if (destroyed) return;
    if (!activeVideo) {
      const sig = 'none';
      if (force || sig !== lastReportedSignature) {
        lastReportedSignature = sig;
        safeSend({ target: 'background', type: 'video_presence', hasVideo: false });
      }
      return;
    }

    const rect = activeVideo.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    const playing = !activeVideo.paused;
    const isAd = isYouTubeAdPlaying();
    const hasVideo = width >= 100 && height >= 60;
    const sig = `${width}x${height}:${playing}:${isAd}`;

    if (force || sig !== lastReportedSignature) {
      lastReportedSignature = sig;
      const freshLoad = hasVideo && !sentFreshLoad;
      if (freshLoad) {
        sentFreshLoad = true;
      }
      safeSend({
        target: 'background',
        type: 'video_presence',
        hasVideo,
        freshLoad,
        width,
        height,
        playing,
        duration: Number.isFinite(activeVideo.duration) ? activeVideo.duration : 0,
        currentTime: activeVideo.currentTime || 0,
        rate: userRate,
        isAd,
      });
    }
  }

  function checkAdTransition() {
    const adNow = isYouTubeAdPlaying();
    if (adNow !== wasAdPlaying) {
      wasAdPlaying = adNow;
      if (adNow) {
        log('YouTube ad started — suppressing sync.');
        clearDriftCorrection();
        clearLocalBuffering(true);
      } else {
        log('YouTube ad ended — restoring rate and requesting resync.');
        remoteApplyingUntil = Date.now() + 800;
        setVideoRateProgrammatically(userRate);
        safeSend({ target: 'background', type: 'ad_ended' });
      }
      reportVideoPresence(true);
    }
  }

  function scanForVideo(forceReport = false) {
    if (destroyed) return;
    const best = pickBestVideo();
    if (best !== activeVideo) {
      clearLocalBuffering(true);
      deferredRemoteState = null;
      activeVideo = best;
      userRate = activeVideo?.playbackRate || 1;
      driftMode = 'none';
      clearTimeout(playPauseTimer);
      clearTimeout(seekEmitTimer);
      pendingRemoteSeek = false;
      clearTimeout(seekGuardTimer);
      attachVideoListeners(activeVideo);
      log('Active video changed:', activeVideo ? `${activeVideo.videoWidth}x${activeVideo.videoHeight}` : 'none');
      reportVideoPresence(true);
    } else if (forceReport) {
      reportVideoPresence(true);
    }
    checkAdTransition();
  }

  function scheduleRescan() {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      scanForVideo(false);
    }, 250);
  }

  async function applyRemoteState(msg) {
    if (!activeVideo) {
      scanForVideo(false);
    }
    if (!activeVideo) {
      return { ok: false, error: 'No active <video> element in frame.', href: location.href };
    }
    if (isYouTubeAdPlaying()) {
      log('Ignoring remote state while YouTube ad is playing.');
      return { ok: true, deferredByAd: true };
    }

    if (activeVideo.readyState === 0) {
      deferredRemoteState = {
        msg,
        receivedAt: Date.now(),
        expiresAt: Date.now() + 10000,
      };
      log('Video metadata not loaded yet (readyState=0) — deferring remote state.');
      if (!isYouTube() && msg.playing && activeVideo.paused) {
        remoteApplyingUntil = Date.now() + 400;
        activeVideo.play().catch(() => {});
      }
      return { ok: true, deferredUntilMetadata: true };
    }
    deferredRemoteState = null;

    if (msg.kind === 'buffering_resume') {
      removeBufferingBanner();
    }

    clearTimeout(playPauseTimer);
    clearTimeout(seekEmitTimer);
    isSeekingLocally = false;
    driftMode = 'none';

    const targetRate = typeof msg.rate === 'number' && msg.rate > 0 ? msg.rate : 1;
    userRate = targetRate;
    setVideoRateProgrammatically(userRate);

    const targetTime = typeof msg.targetTime === 'number' && Number.isFinite(msg.targetTime)
      ? Math.max(0, msg.targetTime)
      : activeVideo.currentTime;

    const timeDiff = Math.abs(activeVideo.currentTime - targetTime);
    const preciseKind =
      msg.kind === 'seek' || msg.kind === 'snapshot' || msg.kind === 'buffering_resume';
    const shouldSeek = preciseKind ? timeDiff > 0.25 : timeDiff > 0.45;

    remoteApplyingUntil = Date.now() + 650;

    if (shouldSeek) {
      pendingRemoteSeek = true;
      clearTimeout(seekGuardTimer);
      seekGuardTimer = setTimeout(() => {
        pendingRemoteSeek = false;
      }, 2500);
      activeVideo.currentTime = targetTime;
    }

    let playOutcome = 'unchanged';
    if (msg.playing && activeVideo.paused) {
      const playPromise = activeVideo.play()
        .then(() => 'started')
        .catch((err) => {
          log('Remote play blocked by autoplay policy:', err?.name, err?.message);
          showAutoplayBanner();
          safeSend({
            target: 'background',
            type: 'autoplay_blocked',
            message: err?.message || 'Browser blocked autoplay.',
          });
          return `blocked:${err?.name || 'Error'}`;
        });

      playOutcome = await Promise.race([
        playPromise,
        new Promise((resolve) => setTimeout(() => resolve('pending'), 700)),
      ]);
    } else if (!msg.playing && !activeVideo.paused) {
      activeVideo.pause();
      playOutcome = 'paused';
    }

    log('Applied remote state:', {
      kind: msg.kind,
      targetTime: targetTime.toFixed(2),
      playing: msg.playing,
      rate: userRate,
      didSeek: shouldSeek,
      playOutcome,
      readyState: activeVideo.readyState,
      videoPausedNow: activeVideo.paused,
    });
    return {
      ok: true,
      playOutcome,
      readyState: activeVideo.readyState,
      paused: activeVideo.paused,
      videoClass: activeVideo.className || '',
      hasSrc: Boolean(activeVideo.currentSrc || activeVideo.src),
      href: location.href,
    };
  }

  function applyDriftTick(msg) {
    if (!activeVideo || activeVideo.paused || !msg.playing) return;
    if (pendingRemoteSeek || isYouTubeAdPlaying() || Date.now() < remoteApplyingUntil) return;

    const tickRate = typeof msg.rate === 'number' && msg.rate > 0 ? msg.rate : 1;
    if (Math.abs(tickRate - userRate) > 0.01) return;

    const drift = activeVideo.currentTime - msg.targetTime;
    const absDrift = Math.abs(drift);

    if (absDrift >= DRIFT_HARD_SEEK_SEC) {
      log(`Hard seek drift=${drift.toFixed(2)}s -> ${msg.targetTime.toFixed(2)}s`);
      driftMode = 'none';
      setVideoRateProgrammatically(userRate);
      pendingRemoteSeek = true;
      clearTimeout(seekGuardTimer);
      seekGuardTimer = setTimeout(() => {
        pendingRemoteSeek = false;
      }, 2500);
      remoteApplyingUntil = Date.now() + 500;
      activeVideo.currentTime = Math.max(0, msg.targetTime);
      return;
    }

    if (absDrift >= DRIFT_IGNORE_SEC || (driftMode !== 'none' && absDrift >= DRIFT_STOP_SEC)) {
      const nextMode = drift < 0 ? 'catchup' : 'slowdown';
      const factor = nextMode === 'catchup' ? 1.05 : 0.95;
      if (driftMode !== nextMode) {
        log(`Smooth drift correction (${nextMode}): drift=${drift.toFixed(2)}s`);
      }
      driftMode = nextMode;
      setVideoRateProgrammatically(userRate * factor);
      return;
    }

    if (driftMode !== 'none' && absDrift < DRIFT_STOP_SEC) {
      log(`Drift settled (${drift.toFixed(2)}s), restoring rate=${userRate}`);
      clearDriftCorrection();
    }
  }

  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target?.id === 'movie_player') {
        checkAdTransition();
      } else if (m.type === 'childList') {
        scheduleRescan();
        break;
      }
    }
  });

  if (document.documentElement) {
    domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  }

  const syncTickTimer = setInterval(() => {
    if (!isContextValid()) {
      cleanup();
      return;
    }
    checkAdTransition();
    if (
      activeVideo &&
      !activeVideo.paused &&
      !activeVideo.seeking &&
      !pendingRemoteSeek &&
      !localBuffering &&
      !isYouTubeAdPlaying()
    ) {
      safeSend({
        target: 'background',
        type: 'local_sync_tick',
        time: activeVideo.currentTime || 0,
        playing: true,
        rate: userRate,
      });
    }
  }, SYNC_TICK_INTERVAL_MS);

  function onFullscreenChange() {
    const mountTarget = getOverlayMountTarget();
    if (bufferingBannerText) {
      showBufferingBanner(bufferingBannerText);
    }
    if (autoplayBanner && mountTarget && autoplayBanner.parentNode !== mountTarget) {
      mountTarget.appendChild(autoplayBanner);
    }
    if (reactionHost && mountTarget && reactionHost.parentNode !== mountTarget) {
      mountTarget.appendChild(reactionHost);
    }
  }
  document.addEventListener('fullscreenchange', onFullscreenChange);

  function onYtNavigate() {
    log('yt-navigate-finish detected');
    setTimeout(() => scanForVideo(true), 300);
  }
  window.addEventListener('yt-navigate-finish', onYtNavigate);

  function onMessage(msg, _sender, sendResponse) {
    if (!msg || msg.target !== 'content') return false;

    try {
      switch (msg.type) {
        case 'probe_videos':
          scanForVideo(true);
          sendResponse({ ok: true, hasVideo: Boolean(activeVideo) });
          return false;

        case 'apply_remote_state':
          applyRemoteState(msg)
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || 'applyRemoteState error' }));
          return true;

        case 'apply_drift_tick':
          applyDriftTick(msg);
          sendResponse({ ok: true });
          return false;

        case 'request_video_state':
          sendResponse({
            ok: Boolean(activeVideo),
            time: activeVideo?.currentTime || 0,
            playing: Boolean(activeVideo && !activeVideo.paused),
            rate: userRate,
            isAd: isYouTubeAdPlaying(),
          });
          return false;

        case 'set_buffering_banner':
          showBufferingBanner(msg.text || '');
          sendResponse({ ok: true });
          return false;

        case 'show_reaction':
          showFloatingReaction(msg.emoji, msg.sender || '');
          sendResponse({ ok: true });
          return false;

        default:
          return false;
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || 'content onMessage error' });
      return false;
    }
  }

  if (isContextValid()) {
    chrome.runtime.onMessage.addListener(onMessage);
  }

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    clearLocalBuffering(true);
    deferredRemoteState = null;
    clearInterval(syncTickTimer);
    clearTimeout(rescanTimer);
    clearTimeout(playPauseTimer);
    clearTimeout(seekEmitTimer);
    clearTimeout(seekGuardTimer);
    domObserver.disconnect();
    detachVideoListeners();
    removeAutoplayBanner();
    removeBufferingBanner();
    removeReactionOverlay();
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    window.removeEventListener('yt-navigate-finish', onYtNavigate);
    if (isContextValid()) {
      chrome.runtime.onMessage.removeListener(onMessage);
    }
  }

  globalThis.__WATCH_PARTY_CLEANUP__ = cleanup;

  scanForVideo(true);
  log('Content script initialized on', location.href);
})();
