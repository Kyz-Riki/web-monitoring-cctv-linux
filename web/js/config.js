/**
 * config.js — Server-Side Camera Configuration Manager
 * Loads and manages cameras via FastAPI backend (/api/cameras & /api/admin/cameras).
 */
window.ConfigManager = (function () {
  var _cameras = [];
  var _isAdmin = false;

  async function _request(url, options) {
    var resp = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
    var data = null;
    try { data = await resp.json(); } catch (e) {}
    if (!resp.ok) {
      var msg = (data && data.detail) ? data.detail : ('HTTP ' + resp.status);
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    return data;
  }

  async function init(options) {
    _isAdmin = !!(options && options.admin);
    await refresh();
  }

  async function refresh() {
    var endpoint = _isAdmin ? '/api/admin/cameras' : '/api/cameras';
    var data = await _request(endpoint);
    _cameras = (data && data.cameras) || [];
    return _cameras;
  }

  function getCameras() {
    return _cameras;
  }

  function getEnabledCameras() {
    return _cameras.filter(function (c) { return c.enabled; });
  }

  function getCameraById(id) {
    return _cameras.find(function (c) { return c.id === id; }) || null;
  }

  function getAreas() {
    var set = {};
    _cameras.forEach(function (c) { if (c.area) set[c.area] = true; });
    return Object.keys(set).sort();
  }

  function getCamerasByArea(area) {
    return _cameras.filter(function (c) { return c.area === area; });
  }

  async function createCamera(payload) {
    var res = await _request('/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res && res.camera) {
      _cameras.push(res.camera);
    }
    return res;
  }

  async function updateCamera(id, payload) {
    var res = await _request('/api/cameras/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res && res.camera) {
      var idx = _cameras.findIndex(function (c) { return c.id === id; });
      if (idx >= 0) _cameras[idx] = res.camera;
      else _cameras.push(res.camera);
    }
    return res;
  }

  async function deleteCamera(id) {
    var res = await _request('/api/cameras/' + encodeURIComponent(id), {
      method: 'DELETE'
    });
    _cameras = _cameras.filter(function (c) { return c.id !== id; });
    return res;
  }

  return {
    init: init,
    refresh: refresh,
    getCameras: getCameras,
    getEnabledCameras: getEnabledCameras,
    getCameraById: getCameraById,
    getAreas: getAreas,
    getCamerasByArea: getCamerasByArea,
    createCamera: createCamera,
    updateCamera: updateCamera,
    deleteCamera: deleteCamera
  };
})();
