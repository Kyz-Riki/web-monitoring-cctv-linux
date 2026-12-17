/**
 * monitor.js — Server-Side Monitor Page Logic
 * Reads ?id=1 (or any registered monitor ID), fetches its active preset & camera
 * metadata from GET /api/monitors/{id}, subscribes to real-time SSE (/api/events),
 * builds the video grid, and connects WebRTC streams via go2rtc proxy.
 */
(function () {
  /* ---- State ---- */
  var monitorId = '1';
  var currentPreset = null;
  var cameraMap = {};       // { cameraId: CameraPublic }
  var players = [];         // WebRTCPlayer instances
  var zoomedTile = null;    // currently zoomed tile element
  var idleTimer = null;
  var eventSource = null;
  var sseWasDisconnected = false;
  var reloadInFlight = false;
  var reloadQueued = false;

  /* ---- Init ---- */
  document.addEventListener('DOMContentLoaded', async function () {
    var params = new URLSearchParams(window.location.search);
    monitorId = params.get('id') || '1';

    document.getElementById('monitor-label').textContent = 'Monitor ' + monitorId;
    document.title = 'CCTV Monitor ' + monitorId;

    await loadMonitorState();
    connectSSE();

    // Fullscreen button
    document.getElementById('btn-fullscreen').addEventListener('click', toggleFullscreen);

    // Fullscreen change event
    document.addEventListener('fullscreenchange', function () {
      document.body.classList.toggle('is-fullscreen', !!document.fullscreenElement);
      setupIdleHide();
    });

    // Escape to exit zoom
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && zoomedTile) {
        exitZoom();
      }
    });

    // Cleanly release WebRTC & SSE connections when tab closes/reloads
    window.addEventListener('beforeunload', cleanupAll);
  });

  function cleanupAll() {
    disconnectAllStreams();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    document.removeEventListener('mousemove', resetIdleTimer);
    clearTimeout(idleTimer);
  }

  /* ---- Server-Side State Loading ---- */
  async function loadMonitorState() {
    if (reloadInFlight) {
      reloadQueued = true;
      return;
    }
    reloadInFlight = true;

    try {
      var resp = await fetch('/api/monitors/' + encodeURIComponent(monitorId), {
        cache: 'no-store'
      });

      if (!resp.ok) {
        var errMsg = 'Gagal memuat konfigurasi monitor (' + resp.status + ')';
        try {
          var errBody = await resp.json();
          if (errBody && errBody.detail) errMsg = errBody.detail;
        } catch (e) {}
        renderMessageState(errMsg);
        return;
      }

      var data = await resp.json();
      var monitor = data.monitor;
      var preset = data.preset || null;
      var cameras = data.cameras || [];

      document.getElementById('monitor-label').textContent =
        (monitor && monitor.name) ? monitor.name : ('Monitor ' + monitorId);
      document.title = 'CCTV — ' +
        ((monitor && monitor.name) ? monitor.name : ('Monitor ' + monitorId));
      document.getElementById('preset-name').textContent =
        preset ? preset.name : 'Belum ada preset aktif';

      currentPreset = preset;
      cameraMap = {};
      cameras.forEach(function (cam) { cameraMap[cam.id] = cam; });

      disconnectAllStreams();
      if (preset) {
        buildGrid(preset);
        connectAllStreams();
      } else {
        renderMessageState('Belum ada preset diterapkan ke monitor ini. Pilih preset dari Dashboard.');
      }
    } catch (err) {
      console.error('[Monitor] Failed to load monitor state:', err);
      renderMessageState('Tidak dapat terhubung ke server. Mencoba lagi otomatis...');
    } finally {
      reloadInFlight = false;
      if (reloadQueued) {
        reloadQueued = false;
        loadMonitorState();
      }
    }
  }

  function renderMessageState(message) {
    disconnectAllStreams();
    currentPreset = null;
    zoomedTile = null;
    var grid = document.getElementById('video-grid');
    grid.innerHTML = '';
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';

    var box = document.createElement('div');
    box.className = 'video-tile empty';
    var label = document.createElement('span');
    label.className = 'empty-label';
    label.style.color = '#9ca3af';
    label.style.fontSize = '15px';
    label.textContent = message;
    box.appendChild(label);
    grid.appendChild(box);
  }

  /* ---- Real-Time Sync via SSE ---- */
  function connectSSE() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    try {
      eventSource = new EventSource('/api/events');

      eventSource.onopen = function () {
        if (sseWasDisconnected) {
          sseWasDisconnected = false;
          console.info('[Monitor] SSE reconnected — syncing latest server state');
          loadMonitorState();
        }
      };

      eventSource.onerror = function () {
        sseWasDisconnected = true;
      };

      eventSource.onmessage = function (ev) {
        if (!ev.data) return;
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        handleServerEvent(msg);
      };
    } catch (err) {
      console.error('[Monitor] SSE failed to initialize:', err);
    }
  }

  function handleServerEvent(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'monitor-changed' && String(msg.monitor_id) === String(monitorId)) {
      loadMonitorState();
      return;
    }

    if (msg.type === 'monitors-updated' && String(msg.monitor_id) === String(monitorId)) {
      loadMonitorState();
      return;
    }

    if (msg.type === 'preset-updated') {
      if (currentPreset && currentPreset.id === msg.preset_id) {
        loadMonitorState();
      }
      return;
    }

    if (msg.type === 'preset-deleted') {
      var affected = msg.affected_monitors || [];
      if (
        (currentPreset && currentPreset.id === msg.preset_id) ||
        affected.map(String).indexOf(String(monitorId)) >= 0
      ) {
        loadMonitorState();
      }
      return;
    }

    if (msg.type === 'cameras-updated') {
      if (!currentPreset) return;
      var usesCamera = (currentPreset.slots || []).some(function (s) {
        return s.camera_id === msg.camera_id;
      });
      if (usesCamera) {
        loadMonitorState();
      }
    }
  }

  /* ---- Grid Building ---- */
  function buildGrid(preset) {
    var grid = document.getElementById('video-grid');
    grid.innerHTML = '';
    grid.style.gridTemplateColumns = 'repeat(' + preset.columns + ', 1fr)';
    grid.style.gridTemplateRows = 'repeat(' + preset.rows + ', 1fr)';

    var totalSlots = preset.rows * preset.columns;
    var slotMap = {};
    (preset.slots || []).forEach(function (s) { slotMap[s.position] = s.camera_id; });

    for (var i = 0; i < totalSlots; i++) {
      var camId = slotMap[i];
      if (camId) {
        var camera = cameraMap[camId] || null;
        if (!camera) {
          grid.appendChild(createDisabledTile(i, camId, 'Kamera tidak ditemukan'));
        } else if (!camera.enabled) {
          grid.appendChild(createDisabledTile(i, camera.name, 'Nonaktif'));
        } else {
          grid.appendChild(createTile(i, camId, camera));
        }
      } else {
        grid.appendChild(createEmptyTile(i));
      }
    }
    zoomedTile = null;
  }

  function createTile(position, camId, camera) {
    var streamId = (camera && camera.stream_id) ? camera.stream_id : camId;
    var tile = document.createElement('div');
    tile.className = 'video-tile show-status';
    tile.dataset.position = position;
    tile.dataset.camId = camId;
    tile.dataset.streamId = streamId;

    var video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('decoding', 'async');
    video.style.transform = 'translateZ(0)';
    video.style.willChange = 'contents';
    tile.appendChild(video);

    var name = document.createElement('div');
    name.className = 'tile-name';
    name.textContent = camera ? camera.name : camId;
    tile.appendChild(name);

    var dot = document.createElement('div');
    dot.className = 'tile-status-dot connecting';
    tile.appendChild(dot);

    var statusText = document.createElement('div');
    statusText.className = 'tile-status-text';
    statusText.textContent = 'Menghubungkan...';
    tile.appendChild(statusText);

    var reconnectBtn = document.createElement('button');
    reconnectBtn.className = 'tile-reconnect';
    reconnectBtn.textContent = 'Reconnect';
    reconnectBtn.style.display = 'none';
    reconnectBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (tile._player) tile._player.reconnect();
    });
    tile.appendChild(reconnectBtn);

    // Click to zoom
    tile.addEventListener('click', function () {
      if (zoomedTile === tile) {
        exitZoom();
      } else {
        enterZoom(tile);
      }
    });

    return tile;
  }

  function createDisabledTile(position, title, reason) {
    var tile = document.createElement('div');
    tile.className = 'video-tile empty show-status';
    tile.dataset.position = position;

    var name = document.createElement('div');
    name.className = 'tile-name';
    name.textContent = title;
    tile.appendChild(name);

    var dot = document.createElement('div');
    dot.className = 'tile-status-dot';
    tile.appendChild(dot);

    var statusText = document.createElement('div');
    statusText.className = 'tile-status-text';
    statusText.textContent = reason;
    tile.appendChild(statusText);

    return tile;
  }

  function createEmptyTile(position) {
    var tile = document.createElement('div');
    tile.className = 'video-tile empty';
    tile.dataset.position = position;

    var label = document.createElement('span');
    label.className = 'empty-label';
    label.textContent = 'Kosong';
    tile.appendChild(label);
    return tile;
  }

  /* ---- Stream Connection ---- */
  function connectAllStreams() {
    var tiles = document.querySelectorAll('.video-tile[data-stream-id]');
    tiles.forEach(function (tile) {
      var streamId = tile.dataset.streamId;
      var video = tile.querySelector('video');
      if (!video || !streamId) return;

      var player = new WebRTCPlayer(video, streamId, {
        onStateChange: function (state) {
          updateTileStatus(tile, state);
        }
      });
      tile._player = player;
      players.push(player);
      player.connect();
    });
  }

  function disconnectAllStreams() {
    players.forEach(function (p) { p.destroy(); });
    players = [];
  }

  function updateTileStatus(tile, state) {
    var dot = tile.querySelector('.tile-status-dot');
    var text = tile.querySelector('.tile-status-text');
    var reconnectBtn = tile.querySelector('.tile-reconnect');

    dot.className = 'tile-status-dot';

    switch (state) {
      case 'connected':
        dot.classList.add('online');
        tile.classList.remove('show-status');
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        break;
      case 'connecting':
        dot.classList.add('connecting');
        text.textContent = 'Menghubungkan...';
        tile.classList.add('show-status');
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        break;
      case 'reconnecting':
        dot.classList.add('reconnecting');
        text.textContent = 'Reconnecting...';
        tile.classList.add('show-status');
        if (reconnectBtn) reconnectBtn.style.display = 'block';
        break;
      case 'failed':
      case 'disconnected':
        dot.classList.add('offline');
        text.textContent = 'Offline';
        tile.classList.add('show-status');
        if (reconnectBtn) reconnectBtn.style.display = 'block';
        break;
      default:
        dot.classList.add('connecting');
        text.textContent = 'Memuat...';
        tile.classList.add('show-status');
        if (reconnectBtn) reconnectBtn.style.display = 'none';
    }
  }

  /* ---- Zoom ---- */
  function enterZoom(tile) {
    var allTiles = document.querySelectorAll('.video-tile');
    allTiles.forEach(function (t) {
      if (t !== tile) t.style.display = 'none';
    });
    tile.classList.add('zoomed');
    zoomedTile = tile;

    var grid = document.getElementById('video-grid');
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
  }

  function exitZoom() {
    if (!zoomedTile) return;
    var allTiles = document.querySelectorAll('.video-tile');
    allTiles.forEach(function (t) { t.style.display = ''; });
    zoomedTile.classList.remove('zoomed');
    zoomedTile = null;

    if (currentPreset) {
      var grid = document.getElementById('video-grid');
      grid.style.gridTemplateColumns = 'repeat(' + currentPreset.columns + ', 1fr)';
      grid.style.gridTemplateRows = 'repeat(' + currentPreset.rows + ', 1fr)';
    }
  }

  /* ---- Fullscreen ---- */
  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(function () {});
    } else {
      document.exitFullscreen();
    }
  }

  /* ---- Idle hide top bar in fullscreen ---- */
  function setupIdleHide() {
    if (!document.fullscreenElement) {
      document.body.classList.remove('is-fullscreen', 'show-bar');
      document.removeEventListener('mousemove', resetIdleTimer);
      clearTimeout(idleTimer);
      return;
    }
    resetIdleTimer();
    document.addEventListener('mousemove', resetIdleTimer);
  }

  function resetIdleTimer() {
    document.body.classList.add('show-bar');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      document.body.classList.remove('show-bar');
    }, 3000);
  }
})();
