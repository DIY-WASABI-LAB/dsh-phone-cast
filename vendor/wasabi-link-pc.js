/**
 * 芥末链路 · PC / Host 端插件（无依赖 UMD）· 批次 4.6 专属号 v1
 *
 * 两种模式：
 *   mode: 'single'（默认）  一个房间一个手机，兼容旧版
 *   mode: 'hub' / 'mesh'    一个房间 N 个 PC + M 个手机；每个 PC 可连全部手机
 *
 * Mesh 版：PC 不再固定叫 host；同一房间可以有多个 PC，各自拥有唯一 peerId。
 *
 * 只经网站信令交换 SDP/ICE，业务数据全部走 WebRTC 点对点。
 *
 * 5.0 协议：入房只走 P-256 签名帧（WasabiId47.createFrame/joinFrame，签名域覆盖设备号 + 房间号 + Key + 时间戳 + nonce）；
 * 无旧版无签名兜底、无票据 / HMAC 握手固定密钥。SECURE_MAGIC 是公开协议粗筛标记，不是凭据。
 * 20261227 信令自查：线上接入点只接受 wss://，拒绝 ws:// / http:// 明文；房间 Key 不进日志与错误文案。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WasabiLinkPC = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  var DEFAULT_ICE_SERVERS = [
    { urls: ['stun:stun.miwifi.com:3478', 'stun:stun.chat.bilibili.com:3478'] },
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }
  ];

  // ===== 协议版本 / 接入点 / 房间号 =====
  // SECURE_MAGIC 是公开协议粗筛标记（线上传 join.magic），【不是鉴权秘密】，不承担准入凭据职责；
  // 准入由服务端按专属号 + 风控完成。本常量仅作协议识别，不进公开 API 导出。
  var SECURE_MAGIC = 'wasabi-link-v1-4ae920cf71dbf1beb90d65979309427d';
  var SECURE_VERSION = '4.6.0'; // 仅历史 4.6 兜底常量；线上 enforce 4.7 后不再入 wire
var CLIENT_VERSION = '5.0.0';
  // RC-04：接入点唯一来自服务端 /api/link-endpoints（页面启动拉取后经 options.endpoints 传入）；
  // 本地不手抄线路清单、不留公网 IP 兜底。
  var LINK_ENDPOINTS = [];
  // 当前活动链路实例：create() 时登记，供全局桥 __link47Reconnect 调它的 reconnect()
  var activeLinkApi = null;
  var ENDPOINT_CACHE_KEY = 'wasabi.link.endpoint.v1';
  var ENDPOINT_CACHE_MS = 60 * 1000;   // RC-04：成功缓存 60 秒；失败立即失效，不缓存失败结果

  // ===== 体限/缓冲口径（契约 RC-02，三端同源）=====
  // v5：完全取消应用层 P2P 流量大小限制（MB 级单条 / 重组 / 代理上限全部移除；分片仅作传输方式保留）。
  var MAX_DC_BYTES = Infinity;
  var CHUNK_BYTES = 16 * 1024;
  var REASSEMBLY_BYTES = Infinity;
  var PROXY_MAX_BYTES = Infinity;
  // 协商完成前远端 ICE 候选缓冲上限；超限关闭对端通道并计数，防异常对端刷候选堆内存。
  var ICE_BUFFER_MAX = 100;
  // 本地 peers 表条目上限（防御性上限；房间 20 人上限由服务端 1013 强制，见 N09）。
  var MAX_PEERS = 32;
  // 房间端点本地提示闸：与服务端 maxRoomPeers=20 对齐，仅本地提示，不替代服务端强制。
  var MAX_ROOM_PEERS = 20;

  // ===== 4.6 专属号：24 字符 base32（A-Z2-7），120 bit CSPRNG，三端同一算法 =====
  var ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  // PC 权威号由宿主（ps1）生成并持久化到 device_id.json，经 config.deviceId 注入；
  // 本 localStorage 键只作缓存镜像，不是第二权威。
  var DEVICE_ID_KEY = 'wasabi.link.device.v1';
  var REPLACED_COOLDOWN_MS = 60000;

  var LINK_ERROR_HINT = {
    ID_INVALID: '专属号格式不正确，请在设置页重新生成或导入',
    ROOM_FULL: '房间已满，换个房间号或稍后再试',
    RATE_LIMIT: '操作过于频繁，60 秒后自动重试',
    REPLACED: '该专属号已在另一台设备登录',
    ROOM_NOT_FOUND: '房间不存在或已过期，请让房主重新创建',
    BAD_KEY: '房间 key 不正确，请核对后重试',
    KEY_REQUIRED: '加入房间需要填写 key',
    KEY_INVALID: '房间 key 需为 4-32 位字母或数字（A-Z0-9）',
    CLIENT_OUTDATED: '客户端版本过旧，需要下载新版本'
  };
  var FATAL_ERROR_CODES = ['ID_INVALID', 'BAD_SIG', 'CLIENT_OUTDATED', 'ROOM_NOT_FOUND', 'BAD_KEY', 'KEY_REQUIRED', 'KEY_INVALID'];

  // 20261227 信令自查：线上信令只允许 wss://（https:// 仅做同义归一），http:// 与 ws:// 一律拒绝
  function normalizeEndpoint(u) {
    var s = String(u == null ? '' : u).trim();
    if (!s) return '';
    s = s.replace(/^https:\/\//i, 'wss://');
    if (!/^wss:\/\//i.test(s)) return '';
    var m = /^(wss):\/\/([^\/?#]+)([^?#]*)/i.exec(s);
    if (!m) return '';
    var host = m[2], path = m[3] || '';
    if (!/\/link$/i.test(path)) path = /\/link\//i.test(path) ? path.replace(/\/link\/.*$/i, '/link') : '/link';
    return 'wss://' + host + path;
  }

  function uniqueEndpoints(list, preferred) {
    var out = [];
    (list || []).forEach(function (x) {
      var n = normalizeEndpoint(x);
      if (n && out.indexOf(n) < 0) out.push(n);
    });
    var p = normalizeEndpoint(preferred);
    if (p) {
      if (out.indexOf(p) < 0) out.unshift(p);
      else if (out[0] !== p) { out.splice(out.indexOf(p), 1); out.unshift(p); }
    }
    return out;
  }

  function healthUrlFor(endpoint) {
    return String(endpoint || '').replace(/^ws/i, 'http').replace(/\/link\/?(\?.*)?$/, '/link/health$1');
  }

  // 5.0 房间号：去空白、转大写、只留 A-Z0-9，固定 8 位字母+数字；由服务器创建时分配。
  function normalizeRoom(value) {
    return String(value == null ? '' : value).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  }
  function isValidRoom(room) { return /^[A-Z0-9]{8}$/.test(String(room || '')); }
  function normalizeKey(value) { return String(value == null ? '' : value).trim().toUpperCase(); }
  function isValidKey(key) { return /^[A-Z0-9]{4,32}$/.test(String(key || '')); }

  // ICE 诊断只保留候选类型/协议/地址族等聚合维度；调用方不得把原始 candidate、
  // IP、SDP 或用户名拼进事件，避免互联日志泄露网络地址和信令凭证。
  function iceCandidateInfo(candidate) {
    var raw = '';
    try {
      if (candidate && typeof candidate === 'object') raw = String(candidate.candidate || '');
      else raw = String(candidate || '');
    } catch (e) { raw = ''; }
    raw = raw.replace(/^candidate:/i, '');
    var type = (/typ\s+([a-z0-9-]+)/i.exec(raw) || [])[1] || 'unknown';
    var proto = (/(?:^|\s)(udp|tcp)(?:\s|$)/i.exec(raw) || [])[1] || 'unknown';
    var family = raw.indexOf(':') >= 0 ? 'v6' : 'v4';
    return { type: String(type).toLowerCase(), proto: String(proto).toLowerCase(), family: family };
  }

  function loadEndpointCache() {
    try {
      var raw = JSON.parse(localStorage.getItem(ENDPOINT_CACHE_KEY) || 'null');
      if (raw && raw.url && Date.now() - Number(raw.at || 0) < ENDPOINT_CACHE_MS) return raw;
    } catch (e) {}
    return null;
  }
  function saveEndpointCache(url) {
    try { localStorage.setItem(ENDPOINT_CACHE_KEY, JSON.stringify({ url: url, at: Date.now() })); } catch (e) {}
  }

  function probeEndpoint(endpoint, cb, timeoutMs) {
    var done = false;
    function finish(ok) { if (done) return; done = true; try { cb(ok); } catch (e) {} }
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', healthUrlFor(endpoint), true);
      xhr.timeout = timeoutMs || 2500;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        var ok = false;
        try { var j = JSON.parse(xhr.responseText); ok = (xhr.status === 200 && j && j.ok === true); } catch (e) {}
        finish(ok);
      };
      xhr.onerror = function () { finish(false); };
      xhr.ontimeout = function () { finish(false); };
      xhr.send(null);
    } catch (e) { finish(false); }
  }

  // 按「上次成功 → 候选顺序」逐个探测；全部失败时仍返回第一个候选，交给 WS 层兜底与后续轮换。
  function chooseEndpoint(list, cb, pinFirst) {
    var order = (list || []).slice();
    if (!order.length) { cb('', false); return; }
    // 显式指定线路（pinFirst）时不让「上次成功接入点」缓存抢先，否则缓存窗口内换线无效。
    var cached = pinFirst ? null : loadEndpointCache();
    if (cached && order.indexOf(cached.url) >= 0 && order[0] !== cached.url) {
      order.splice(order.indexOf(cached.url), 1);
      order.unshift(cached.url);
    }
    var i = 0;
    function next() {
      if (i >= order.length) { cb(order[0], false); return; }
      var ep = order[i++];
      probeEndpoint(ep, function (ok) {
        // 探测只证明 /link/health 可达，不代表 WS 能入房；缓存只在真正 joined 后写入。
        if (ok) { cb(ep, true); } else next();
      });
    }
    next();
  }

  // N11：统一安全随机数入口；crypto 不可用时直接报错，不回退 Math.random 弱熵。
  function secureRandomBytes(n) {
    if (typeof crypto === 'undefined' || !crypto.getRandomValues) {
      throw new Error('当前环境缺少 crypto.getRandomValues，无法生成安全随机数');
    }
    var buf = new Uint8Array(n);
    crypto.getRandomValues(buf);
    return buf;
  }

  function genRoom() {
    var out = 'W';
    var buf = secureRandomBytes(7);
    for (var i = 0; i < buf.length; i++) out += ROOM_ALPHABET[buf[i] & 31]; // 位掩码替代取模，消除取模偏差
    return out;
  }

  function genPeerId() {
    var out = 'P';
    var buf = secureRandomBytes(6);
    for (var i = 0; i < buf.length; i++) out += ROOM_ALPHABET[buf[i] & 31];
    return out;
  }

  // 15 字节（120 bit）按 5 bit 一组编码为 24 字符 base32（A-Z2-7）。
  function genDeviceId() {
    var bytes = secureRandomBytes(15);
    var out = '';
    var bitBuf = 0, bits = 0;
    for (var i = 0; i < bytes.length; i++) {
      bitBuf = (bitBuf << 8) | bytes[i];
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        out += ID_ALPHABET[(bitBuf >> bits) & 31];
      }
    }
    return out.slice(0, 24);
  }

  // 规范化：去空白与连字符、转大写；合法返回 24 位大写串，否则返回 ''。
  function normalizeDeviceId(value) {
    var s = String(value == null ? '' : value).replace(/[\s\-_]+/g, '').toUpperCase();
    return /^[A-Z2-7]{24}$/.test(s) ? s : '';
  }
  function isValidDeviceId(value) { return !!normalizeDeviceId(value); }
  // UI 显示：4 组 6 位，用 '-' 分隔。
  function formatDeviceId(value) {
    var s = normalizeDeviceId(value);
    if (!s) return '';
    return s.replace(/(.{6})(.{6})(.{6})(.{6})/, '$1-$2-$3-$4');
  }
  function loadCachedDeviceId() {
    try { return normalizeDeviceId(localStorage.getItem(DEVICE_ID_KEY) || ''); } catch (e) { return ''; }
  }
  function cacheDeviceId(id) {
    try { if (id) localStorage.setItem(DEVICE_ID_KEY, id); } catch (e) {}
  }

  function linkErrHint(err) {
    var code = String((err && (err.code || (err.error && err.error.code))) || '');
    if (LINK_ERROR_HINT[code]) return LINK_ERROR_HINT[code];
    return (err && err.message) || '';
  }

  function safeIceServers(list) {
    if (!list) return [];
    return list.filter(function (s) {
      var urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      // 与手机端同策略：TURN 由调用方显式传入才生效，这里只做协议白名单，不能把 TURN 过滤掉。
      return urls.every(function (u) { return typeof u === 'string' && /^(stun|stuns|turn|turns):/i.test(u); });
    });
  }

  // N15：TURN 拼接前校验 host/port/transport 形态与范围；非法条目丢弃，不进 ICE 池。
  function validRelayHost(h) {
    h = String(h || '').trim();
    if (!h || h.length > 253 || /\s/.test(h)) return false;
    if (/^(turn|turns|stun|stuns):/i.test(h)) return false; // 不允许带协议头/路径/查询
    if (/[\/?#@\\]/.test(h)) return false;
    if (/^\[[0-9a-fA-F:.]+\]$/.test(h)) return true; // IPv6 括号形
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
      return h.split('.').every(function (n) { return Number(n) <= 255; });
    }
    return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(h);
  }
  function validRelayPort(p) {
    var n = Number(p);
    return Number.isInteger(n) && n >= 1 && n <= 65535;
  }
  // R6-B-05：TURN username/credential 字符集/长度校验：≤128 字符，剔除 & # ?、空白与控制符；
  // 空凭证由上层「缺凭证丢弃」口径处理，本函数只校验非空值的形状。
  function validRelayCred(v) {
    v = String(v == null ? '' : v);
    if (!v) return false;
    if (v.length > 128) return false;
    if (/[\s&#?]/.test(v)) return false;
    if (/[\u0000-\u001f\u007f]/.test(v)) return false;
    return true;
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
    var enc = unescape(encodeURIComponent(text));
    var out = new Uint8Array(enc.length);
    for (var i = 0; i < enc.length; i++) out[i] = enc.charCodeAt(i);
    return out;
  }

  function create(options) {
    options = options || {};
    // 默认走三端共用的候选表；显式传 endpoints 时以它为准，传单个 endpoint 则锁定该点不做回退。
    var endpoints = (options.endpoints && options.endpoints.length)
      ? uniqueEndpoints(options.endpoints, options.endpoint)
      : (options.endpoint ? [normalizeEndpoint(options.endpoint)] : LINK_ENDPOINTS.slice());
    var endpoint = endpoints[0];
    var action = String(options.action || (options.room ? 'join' : 'create')).toLowerCase();
    if (action !== 'create' && action !== 'join') action = 'join';
    var key = normalizeKey(options.key);
    var room = action === 'create' ? '' : normalizeRoom(options.room || '');
    if (action === 'join' && !isValidRoom(room)) throw new Error('房间号需为 8 位字母+数字（A-Z0-9），当前：' + room);
    if (action === 'join' && !isValidKey(key)) throw new Error('加入房间需要 4-32 位字母或数字 key');
    if (action === 'create' && key && !isValidKey(key)) throw new Error('key 格式不正确（需为 4-32 位字母或数字 A-Z0-9）');

    // 4.6：专属号优先级 = 宿主注入（权威）> 本地缓存镜像 > 当场生成；写入镜像仅作缓存。
    var deviceId = normalizeDeviceId(options.deviceId) || loadCachedDeviceId() || genDeviceId();
    cacheDeviceId(deviceId);

    var mode = (options.mode || (options.hub ? 'mesh' : 'single')).toLowerCase();
    var myPeerId = String(options.peerId || genPeerId()).toUpperCase();
    var iceServers = safeIceServers(
      options.iceServers === false ? [] :
        (options.iceServers && options.iceServers.length ? options.iceServers : DEFAULT_ICE_SERVERS)
    );
    // 20261227：按用户口径删除 TURN 中继（不作为保底）。不再读取 options.relay、不向 ICE 池注入 turn: 条目，只走默认 ICE 服务器直连。
    // C-23：ICE 传输策略可由调用方显式指定（all/relay/host/srflx），缺省保持原 'all'。
    var icePolicy = String(options.iceTransportPolicy || 'all').toLowerCase();
    if (['all', 'relay', 'host', 'srflx'].indexOf(icePolicy) < 0) icePolicy = 'all';
    var autoReconnect = options.autoReconnect !== false;
    var debug = !!options.debug;

    // 接入点轮换状态：只有多条候选时才回退；探测成功过的点在没有失败前不再重复探测。
    var epIndex = Math.max(0, endpoints.indexOf(endpoint));
    var endpointVerified = false;
    var joinedThisSocket = false;
    // 连接代际：旧 socket 闭合回调若属于过期代际，不得改动任何全局状态；
    // gotReplaced 标记当前代际是否真正收到过 t:"replaced" 帧。
    var connGen = 0;
    var gotReplaced = false;

    var listeners = {};
    var ws = null;
    var peers = {};           // peerId -> { pc, dc, ice, queue, state }
    var closed = false, manualClose = false;
    var reconnectTimer = null, attempts = 0;
    var malformedFrames = 0;
    var inboundTooLarge = 0;   // R6-B-02：入站超限帧计数（不解析、不投递页面）
    var lastCloseCode = 0, lastCloseReason = '';
    var kickedOut = false;
    var status = 'idle';
    // 顶号冷却：收到 replaced 时刻起 60 秒内禁止自动重连；冷却期只展示倒计时。
    var replacedUntil = 0;
    // 与手机端一致：信令 25s 一次 ping，75s 没 pong 主动断开重连；
    // 每个 DataChannel 25s 一次应用层 ping，45s 没 pong 关通道重新协商。
    var lastSigPongAt = 0;
    var iceOverflowCount = 0;

    function log() {
      if (debug && typeof console !== 'undefined') {
        console.log.apply(console, ['[wasabi-link:pc]'].concat([].slice.call(arguments)));
      }
    }
    function emit(name, data) {
      (listeners[name] || []).forEach(function (fn) {
        try { fn(data); } catch (e) { log('listener error', e); }
      });
      if (name === 'state') (listeners['*'] || []).forEach(function (fn) {
        try { fn({ event: name, data: data }); } catch (e) {}
      });
    }
    function on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return api; }
    function off(name, fn) {
      if (!listeners[name]) return api;
      listeners[name] = listeners[name].filter(function (x) { return x !== fn; });
      return api;
    }

    function wsSend(obj) {
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
      }
      return false;
    }

    function connectedPeers() {
      return Object.keys(peers).filter(function (pid) {
        var p = peers[pid];
        return p && p.dc && p.dc.readyState === 'open';
      });
    }
    function recomputeStatus() {
      if (closed) return;
      // 被顶号/房间关闭/踢出是终止态，不能被 DataChannel 的异步 close 回调改回 offline。
      if (kickedOut) return;
      if (connectedPeers().length) setStatus('connected');
      else if (Object.keys(peers).some(function (pid) { return peers[pid].pc; })) setStatus('negotiating');
      else if (ws && ws.readyState === 1) setStatus('waiting');
      else setStatus('offline');
    }
    function setStatus(s) {
      if (status === s) return;
      status = s;
      emit('state', { status: s, room: room });
    }

    function ensurePeer(pid) {
      if (peers[pid]) return peers[pid];
      // N25：peers 表按 peerId 去重（对象键天然去重），并设本地条目上限；
      // 超上限的新对端返回不入库的存根，不参与连接/列表/状态统计。
      if (Object.keys(peers).length >= MAX_PEERS) {
        log('peer table cap reached, ignore', pid);
        return { pc: null, dc: null, ice: [], queue: [], binQueue: [], state: 'idle',
          channelCreated: false, reopenTimer: null, restartTimer: null,
          lastPongAt: 0, lastPingAt: 0, deviceId: '', relayNotified: false, capped: true };
      }
      peers[pid] = {
        pc: null, dc: null, ice: [], queue: [], binQueue: [], state: 'idle',
        channelCreated: false, reopenTimer: null, restartTimer: null,
        lastPongAt: 0, lastPingAt: 0, deviceId: '', relayNotified: false
      };
      return peers[pid];
    }

    function clearPeerTimers(p) {
      if (!p) return;
      clearTimeout(p.reopenTimer);
      clearTimeout(p.restartTimer);
      clearInterval(p.drainTimer);
      p.reopenTimer = null;
      p.restartTimer = null;
      p.drainTimer = null;
    }

    function closePeer(pid) {
      var p = peers[pid];
      if (!p) return;
      clearPeerTimers(p);
      if (p.dc) { try { p.dc.close(); } catch (e) {} }
      if (p.pc) { try { p.pc.close(); } catch (e) {} }
      delete peers[pid];
      emit('peer-close', { peerId: pid, room: room });
      recomputeStatus();
    }

    function closeAllPeers() {
      Object.keys(peers).forEach(function (pid) { closePeer(pid); });
      peers = {};
    }

    // 4.6：信令转发帧不再带 ts/nonce/kid/sig；原样把 SDP/ICE 转给对端。
    function sigTo(pid, data) {
      return wsSend({ t: 'sig', to: pid, data: data });
    }

    function bindChannel(pid, channel) {
      var p = ensurePeer(pid);
      p.dc = channel;
      p.dc.binaryType = 'arraybuffer';
      p.dc.onopen = function () {
        p.state = 'open';
        p.lastPongAt = Date.now();
        emit('peer-open', { peerId: pid, room: room, deviceId: p.deviceId || '' });
        emit('open', { peerId: pid, room: room, deviceId: p.deviceId || '' });
        // C-22：通道打开后分批排空文本/二进制积压，每批 16 条、间隔 20ms，避免一次性塞爆通道。
        var pending = p.queue.splice(0).concat(p.binQueue.splice(0).map(function (b) { return { __bin: b }; }));
        p.drainTimer = setInterval(function () {
          if (!p.dc || p.dc.readyState !== 'open') { clearInterval(p.drainTimer); p.drainTimer = null; return; }
          var batch = pending.splice(0, 16);
          if (!batch.length) { clearInterval(p.drainTimer); p.drainTimer = null; return; }
          batch.forEach(function (item) {
            try { if (item && item.__bin !== undefined) p.dc.send(item.__bin); else p.dc.send(item); } catch (e) {}
          });
        }, 20);
        recomputeStatus();
      };
      p.dc.onmessage = function (e) {
        var payload = e.data;
        // R6-B-02：入站单条消息先按 MAX_DC_BYTES(8MB) 计量：字符串按 UTF-8 字节、二进制按 byteLength；
        // 超限丢弃并计数，不解析、不投递页面。
        // R7-B-N03：不可计量形状（非 string/非 ArrayBuffer/非视图）按丢弃计数处理，
        // 不按 0 字节放行；binaryType='arraybuffer' 既有口径不变。
        var inBytes;
        if (typeof payload === 'string') inBytes = utf8Bytes(payload).length;
        else if (payload instanceof ArrayBuffer) inBytes = payload.byteLength;
        else if (ArrayBuffer.isView(payload)) inBytes = payload.byteLength;
        else {
          inboundTooLarge++;
          log('drop inbound message unmeasurable shape', pid, 'count', inboundTooLarge);
          if (inboundTooLarge <= 20) {
            emit('queue-full', { peerId: pid, kind: 'inbound-unmeasurable', limit: MAX_DC_BYTES });
          }
          return;
        }
        if (inBytes > MAX_DC_BYTES) {
          inboundTooLarge++;
          log('drop inbound message too large', pid, inBytes, 'count', inboundTooLarge);
          if (inboundTooLarge <= 20) {
            emit('queue-full', { peerId: pid, kind: 'inbound-too-large', bytes: inBytes, limit: MAX_DC_BYTES });
          }
          return;
        }
        // 手机每 25s 发一次应用层心跳；PC 必须回 pong，否则手机 45s 后会判定
        // DataChannel 假死并主动 close，表现就是“连着连着总断线、随后重新协商”。
        if (payload === '__wasabi_ping__') {
          p.lastPongAt = Date.now();
          try { p.dc.send('__wasabi_pong__'); } catch (err) {}
          return;
        }
        if (payload === '__wasabi_pong__') { p.lastPongAt = Date.now(); return; }
        if (typeof payload === 'string') {
          var parsed, parsedOk = false;
          try { parsed = JSON.parse(payload); parsedOk = true; } catch (err) { parsedOk = false; }
          // N24：仅「抛异常」的解析失败打 __raw 隔离；合法 JSON null 按空值形状投递（R6-B-12）。
          payload = parsedOk ? parsed : { __raw: true, text: payload };
        }
        emit('peer-message', { peerId: pid, data: payload, deviceId: p.deviceId || '' });
        if (mode !== 'hub') emit('message', payload);
      };
      p.dc.onclose = function () {
        // 迟到的旧通道 close 不能把新通道清掉。
        if (p.dc !== channel) return;
        p.dc = null;
        p.state = 'closed';
        emit('close', { peerId: pid, room: room });
        recomputeStatus();
        // 对端切后台/网络抖动导致通道断开时，不把自己留在“有 pc、没 channel”的
        // 死状态：用同一条 RTCPeerConnection 重建 DataChannel 并做一次 ICE restart。
        if (!closed && p.pc) scheduleReopen(pid, 1200);
      };
      p.dc.onerror = function (e) {
      // 房间被关闭/主动断开时浏览器会补发无信息的 DOM error，别覆盖明确提示。
      if (closed || manualClose || kickedOut) return;
      if (p.dc && p.dc.readyState !== 'open') return;
      if (!(e && e.error)) return;
      emit('error', { peerId: pid, type: 'dc-error', error: e.error });
    };
    }

    function flushIce(pid) {
      var p = peers[pid];
      if (!p || !p.pc) return;
      p.ice.forEach(function (c) { p.pc.addIceCandidate(c).catch(function () {}); });
      p.ice = [];
    }

    function bumpIceCount(map, key) {
      var k = String(key || 'unknown');
      map[k] = (map[k] || 0) + 1;
    }

    function iceFamilyOfAddress(addr) {
      var s = String(addr || '');
      if (!s) return 'unknown';
      return s.indexOf(':') >= 0 ? 'v6' : 'v4';
    }

    function iceStatsBucket(c) {
      if (!c) return '';
      return [
        c.candidateType || 'unknown',
        c.protocol || 'unknown',
        iceFamilyOfAddress(c.address || c.ip)
      ].join('/');
    }

    function iceCountsText(map) {
      return Object.keys(map || {}).sort().map(function (k) { return k + '×' + map[k]; }).join(',');
    }

    // 从 WebRTC 统计里提取当前选中/提名链路。只输出 host/srflx/relay、udp/tcp、v4/v6，
    // 不输出 candidate 地址、端口、username、credential 或 SDP。
    function reportIceDiag(pid, reason) {
      var p = peers[pid];
      if (!p || !p.pc || typeof p.pc.getStats !== 'function') return;
      var now = Date.now();
      if (p.iceDiagAt && now - p.iceDiagAt < 3000) return;
      p.iceDiagAt = now;
      Promise.resolve(p.pc.getStats()).then(function (stats) {
        if (!peers[pid] || peers[pid].pc !== p.pc) return;
        var local = {}, remote = {};
        var candidates = {};
        var pair = null, fallbackPair = null, fallbackBytes = -1;
        stats.forEach(function (r) {
          if (!r) return;
          if (r.type === 'local-candidate') {
            var lk = iceStatsBucket(r);
            if (lk) { candidates[r.id] = lk; bumpIceCount(local, lk); }
          } else if (r.type === 'remote-candidate') {
            var rk = iceStatsBucket(r);
            if (rk) { candidates[r.id] = rk; bumpIceCount(remote, rk); }
          } else if (r.type === 'candidate-pair') {
            var bytes = Number(r.bytesReceived || 0) + Number(r.bytesSent || 0);
            if (!fallbackPair || bytes > fallbackBytes) { fallbackPair = r; fallbackBytes = bytes; }
            if (!pair && (r.selected || r.nominated || r.state === 'succeeded')) pair = r;
          }
        });
        if (!pair) pair = fallbackPair;
        var selectedLocal = pair ? candidates[pair.localCandidateId] || '' : '';
        var selectedRemote = pair ? candidates[pair.remoteCandidateId] || '' : '';
        var viaRelay = selectedLocal.indexOf('relay/') === 0 || selectedRemote.indexOf('relay/') === 0;
        emit('ice-diag', {
          peerId: pid,
          reason: String(reason || ''),
          connectionState: p.pc.connectionState || '',
          iceState: p.pc.iceConnectionState || '',
          local: local,
          remote: remote,
          localText: iceCountsText(local) || iceCountsText(p.iceLocalCounts),
          remoteText: iceCountsText(remote),
          selectedLocal: selectedLocal,
          selectedRemote: selectedRemote,
          relay: viaRelay
        });
      }).catch(function () {});
    }

    function preparePeer(pid) {
      var p = ensurePeer(pid);
      if (p.capped) return null;
      if (p.pc && p.pc.connectionState !== 'closed') return p.pc;
      if (p.pc) { p.pc = null; p.dc = null; p.channelCreated = false; p.ice = []; }
      log('preparePeer', pid);
      p.pc = new RTCPeerConnection({ iceServers: iceServers, iceTransportPolicy: icePolicy, bundlePolicy: 'max-bundle', iceCandidatePoolSize: 4 });
      p.ice = [];
      p.queue = p.queue || [];
      p.state = 'negotiating';
      p.channelCreated = false;
      p.iceLocalCounts = {};
      p.iceDiagAt = 0;

      p.pc.onicecandidate = function (e) {
        if (!e.candidate) return;
        try { bumpIceCount(p.iceLocalCounts, iceCandidateInfo(e.candidate).type + '/' + iceCandidateInfo(e.candidate).proto + '/' + iceCandidateInfo(e.candidate).family); } catch (diagErr) {}
        var c = e.candidate.toJSON ? e.candidate.toJSON() : {
          candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid,
          sdpMLineIndex: e.candidate.sdpMLineIndex
        };
        sigTo(pid, { type: 'candidate', candidate: c });
      };
      p.pc.onicecandidateerror = function (e) {
        if (!debug) return;
        log('ice-candidate-error', pid, e.errorCode || '', e.errorText || '', e.url || '');
      };
      p.pc.onconnectionstatechange = function () {
        if (!p.pc) return;
        log('pc', pid, p.pc.connectionState);
        if (p.pc.connectionState === 'connected') {
          p.state = 'connected';
          p.relayNotified = false;
          clearTimeout(p.restartTimer); p.restartTimer = null;
          reportIceDiag(pid, 'connected');
          recomputeStatus();
          return;
        }
        if (p.pc.connectionState === 'failed' || p.pc.connectionState === 'disconnected') {
          p.state = 'waiting';
          reportIceDiag(pid, p.pc.connectionState);
          // C-25：ICE 失败/断开时补发 relay-needed（页面据此拉起 TURN 配置），同一对端只报一次。
          if (!p.relayNotified) {
            p.relayNotified = true;
            emit('relay-needed', { peerId: pid, reason: p.pc.connectionState });
          }
          // ICE 断了不要干等：几秒内没恢复就做一次 ICE restart。
          if (!p.restartTimer) {
            p.restartTimer = setTimeout(function () {
              p.restartTimer = null;
              restart(pid);
            }, p.pc.connectionState === 'failed' ? 1200 : 4000);
          }
        }
        recomputeStatus();
      };
      p.pc.ondatachannel = function (e) { bindChannel(pid, e.channel); };
      return p.pc;
    }

    function makePeer(pid) {
      var p = ensurePeer(pid);
      if (p.capped) return p;
      log('makePeer', pid);
      var pc = preparePeer(pid);
      if (!pc) return p;
      if (!p.channelCreated || !p.dc || p.dc.readyState === 'closed') {
        p.channelCreated = true;
        bindChannel(pid, pc.createDataChannel('wasabi', { ordered: true }));
      }
      return p;
    }

    function offerTo(pid) {
      log('offerTo', pid);
      var p = makePeer(pid);
      p.pc.createOffer().then(function (d) { return p.pc.setLocalDescription(d); }).then(function () {
        sigTo(pid, { type: 'offer', sdp: p.pc.localDescription.sdp });
      }).catch(function (e) { emit('error', { peerId: pid, error: e }); });
    }

    function scheduleReopen(pid, delay) {
      var p = peers[pid];
      if (!p || !p.pc || closed) return;
      clearTimeout(p.reopenTimer);
      p.reopenTimer = setTimeout(function () {
        p.reopenTimer = null;
        var q = peers[pid];
        if (!q || !q.pc || q.dc || closed) return;
        if (q.pc.connectionState === 'closed') return;
        if (q.pc.signalingState !== 'stable') { scheduleReopen(pid, 1500); return; }
        if (!q.channelCreated || !q.dc) {
          q.channelCreated = true;
          bindChannel(pid, q.pc.createDataChannel('wasabi', { ordered: true }));
        }
        q.pc.createOffer({ iceRestart: true }).then(function (d) {
          return q.pc.setLocalDescription(d);
        }).then(function () {
          sigTo(pid, { type: 'offer', sdp: q.pc.localDescription.sdp });
          emit('peer-reopen', { peerId: pid, room: room });
        }).catch(function (e) {
          emit('error', { peerId: pid, error: e });
          scheduleReopen(pid, 2000);
        });
      }, delay || 1200);
    }

    function restart(pid) {
      var p = peers[pid];
      if (!p || !p.pc || closed || p.pc.signalingState !== 'stable') return false;
      // DataChannel 已经关掉时，单做 ICE restart 不会把通道救回来；先补一条新通道。
      if (!p.dc || p.dc.readyState === 'closed') {
        p.channelCreated = true;
        bindChannel(pid, p.pc.createDataChannel('wasabi', { ordered: true }));
      }
      try { p.pc.restartIce(); } catch (e) { emit('error', { peerId: pid, error: e }); return false; }
      p.state = 'negotiating';
      p.ice = [];
      p.pc.createOffer({ iceRestart: true }).then(function (d) { return p.pc.setLocalDescription(d); }).then(function () {
        sigTo(pid, { type: 'offer', sdp: p.pc.localDescription.sdp });
        emit('ice-restart', { peerId: pid });
      }).catch(function (e) { emit('error', { peerId: pid, error: e }); });
      return true;
    }

    function restartAll() {
      var ids = Object.keys(peers), ok = false;
      ids.forEach(function (pid) { ok = restart(pid) || ok; });
      return ok;
    }

    function onSignal(pid, data) {
      if (!data || !data.type) return;
      var p = ensurePeer(pid);
      if (p.capped) return;
      if (!p.pc) preparePeer(pid);

      if (data.type === 'answer') {
        if (!p.pc) return;
        p.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
          .then(function () { flushIce(pid); })
          .catch(function (e) { emit('error', { peerId: pid, error: e }); });
      } else if (data.type === 'candidate' && data.candidate) {
        if (p.pc && p.pc.remoteDescription && p.pc.remoteDescription.type) {
          p.pc.addIceCandidate(data.candidate).catch(function () {});
        } else {
          // N14：协商完成前远端候选缓冲设上限；超限关闭对端通道并计数，防刷候选堆内存。
          if (p.ice.length >= ICE_BUFFER_MAX) {
            iceOverflowCount++;
            log('ice buffer overflow', pid, 'count', iceOverflowCount);
            closePeer(pid);
            return;
          }
          p.ice.push(data.candidate);
        }
      } else if (data.type === 'offer') {
        p.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp }).then(function () {
          flushIce(pid);
          return p.pc.createAnswer();
        }).then(function (a) { return p.pc.setLocalDescription(a); }).then(function () {
          sigTo(pid, { type: 'answer', sdp: p.pc.localDescription.sdp });
        }).catch(function (e) { emit('error', { peerId: pid, error: e }); });
      }
    }

    function handle(msg) {
      switch (msg.t) {
        case 'joined':
          if (msg.peerId) myPeerId = String(msg.peerId).toUpperCase();
          if (msg.room) room = normalizeRoom(msg.room);
          if (msg.key) key = normalizeKey(msg.key);
          if (msg.created) action = 'join';
          attempts = 0;
          joinedThisSocket = true;
          endpointVerified = true;
          saveEndpointCache(endpoint);
          emit('joined', msg);
          setStatus('waiting');
          break;
        case 'peer-list':
          emit('peer-list', msg);
          break;
        case 'peer-join':
          emit('peer-join', { peerId: msg.peerId, room: room });
          break;
        case 'peer-ready':
          emit('peer', msg);
          if (msg.initiator !== false) offerTo(msg.peerId);
          else preparePeer(msg.peerId);
          recomputeStatus();
          break;
        case 'sig':
          var fromPid = String(msg.from || msg.peerId || '').toUpperCase();
          var sigData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          // N49：非表内对端消息隔离（首次接触的 offer 除外，由 onSignal 建表；answer/candidate 必须已有表项）。
          if (!peers[fromPid] && sigData.type !== 'offer') {
            log('drop sig from non-member peer', fromPid);
            return;
          }
          onSignal(fromPid, msg.data);
          break;
        case 'peer-gone':
          emit('peer-gone', { peerId: msg.peerId, room: room, role: msg.role, why: msg.why });
          closePeer(msg.peerId);
          break;
        case 'waiting':
          attempts = 0;
          setStatus('waiting');
          emit('waiting', msg);
          break;
        case 'error': {
          // 服务端错误帧 {"t":"error","why":C,"code":C}，C ∈ ID_INVALID / ROOM_FULL / RATE_LIMIT。
          var ecode = String(msg.code || msg.why || '');
          if (FATAL_ERROR_CODES.indexOf(ecode) >= 0) kickedOut = true;
          // 4.7/5.0：NOT_PAIRED 帧带 pair_code/pair_ttl/pc_id，供 PC 侧授权面板与配对码弹窗使用；
          // 不能只保留 code/why/message，否则手机授权码显示不出来。
          emit('error', { type: 'link-error', code: ecode, why: msg.why,
            message: LINK_ERROR_HINT[ecode] || msg.why || '',
            pair_code: msg.pair_code, pair_ttl: msg.pair_ttl, pc_id: msg.pc_id });
          break;
        }
        case 'replaced':
          // 4.6：专属号被另一台设备顶号。断开当前连接，60 秒内禁止自动重连；冷却期只展示倒计时。
          gotReplaced = true;
          replacedUntil = Date.now() + REPLACED_COOLDOWN_MS;
          kickedOut = true;
          closeAllPeers();
          setStatus('replaced');
          if (ws) { try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); } catch (e) {} ws = null; }
          emit('replaced', { code: 'REPLACED', message: LINK_ERROR_HINT.REPLACED, cooldownMs: REPLACED_COOLDOWN_MS });
          break;
        case 'pong':
          lastSigPongAt = Date.now();
          break;
      }
    }

    function setEndpoint(ep, verified) {
      endpoint = ep;
      epIndex = Math.max(0, endpoints.indexOf(ep));
      endpointVerified = !!verified;
      emit('endpoint', { endpoint: endpoint, index: epIndex, verified: endpointVerified, total: endpoints.length });
    }

    function rotateEndpoint() {
      if (endpoints.length < 2) return false;
      var before = endpoint;
      var next = endpoints[(epIndex + 1) % endpoints.length];
      setEndpoint(next, false);
      log('endpoint switch', before, '->', next);
      return before !== next;
    }

    function connect() {
      if (closed) return api;
      manualClose = false;
      kickedOut = false;
      clearTimeout(reconnectTimer);
      setStatus('signaling');

      function proceed() { openSocket(); }

      if (endpointVerified) { proceed(); return api; }
      chooseEndpoint(endpoints, function (ep, ok) {
        if (ep) setEndpoint(ep, ok);
        proceed();
      }, !!options.endpoint);
      return api;
    }

    function openSocket() {
      joinedThisSocket = false;
      var gen = ++connGen;
      gotReplaced = false;
      // C-03：重连前先关闭旧 WebSocket 并清空旧闭包引用，避免双 socket 并存、同一条信令/消息双发。
      if (ws) {
        try {
          ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null;
          ws.close();
        } catch (e) {}
        ws = null;
      }
      try { ws = new WebSocket(endpoint); } catch (e) { emit('error', e); scheduleReconnect(); return; }

      ws.onopen = function () {
        // 连上 TCP/WS 不等于进房成功：服务端还会校验房间/专属号，失败会立刻 1008。
        // 所以 attempts 只在收到 joined / waiting 时清零，否则重连退避会被无限重置。
        lastSigPongAt = Date.now();
        log('ws open', endpoint);
        // 4.7：P-256 身份 join（id/pubkey/ts/nonce/sig），签名 64B P1363 由 WasabiId47 产出；multi 与手机/README 对齐。
        var ID = (typeof window !== 'undefined') ? window.WasabiId47 : null;
        if (ID) {
          var fp;
          if (action === 'create') {
            if (typeof ID.createFrame !== 'function') {
              kickedOut = true;
              emit('error', { type: 'link-fatal', code: 'ID_FAIL', error: new Error('wasabi-id47.js 版本过旧：缺少 createFrame') });
              try { ws.onclose = null; ws.close(); } catch (e) {}
              return;
            }
            fp = ID.createFrame('pc', { magic: SECURE_MAGIC, clientVersion: CLIENT_VERSION, multi: true, peerId: myPeerId, key: key });
          } else {
            fp = ID.joinFrame(room, 'pc', { magic: SECURE_MAGIC, clientVersion: CLIENT_VERSION, multi: true, peerId: myPeerId, key: key });
          }
          fp.then(function (f47) { wsSend(f47); })
            .catch(function (e47) { kickedOut = true; emit('error', { type: 'link-fatal', code: 'ID_FAIL', error: e47 }); });
          return;
        }
        // 4.6 兜底已禁用：线上 4.7 门禁下必被 CLIENT_OUTDATED(4009) 拒绝。缺身份模块直接终止，
        // 不再发无签名 join、不再无意义重试，也不把“缺模块”误报成“版本过旧”。
        kickedOut = true;
        emit('error', { type: 'link-fatal', code: 'ID_FAIL', error: new Error('wasabi-id47.js 未加载') });
        try { ws.onclose = null; ws.close(); } catch (e) {}
        return;
      };
      ws.onmessage = function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) {
          // C-20：畸形帧计数并上报（前 20 条发 error，避免刷屏），不打断现有连接。
          malformedFrames++;
          if (malformedFrames <= 20) emit('error', { type: 'malformed-frame', count: malformedFrames });
          return;
        }
        handle(msg);
        // 4.7：错误帧/入房成功透出给 UI 层（配对码、九码文案、CLIENT_OUTDATED 下载入口）
        try {
          if (msg && msg.t === 'error' && msg.code) {
            window.dispatchEvent(new CustomEvent('wasabi-link-error', { detail: msg }));
          } else if (msg && msg.t === 'joined') {
            window.dispatchEvent(new CustomEvent('wasabi-link-joined', { detail: msg }));
          }
        } catch (e0) {}
      };
      ws.onerror = function () { emit('error', { type: 'ws-error' }); };
      ws.onclose = function (ev) {
        // 过期代际：新连接已经建立，旧 socket 的闭合回调直接忽略，不毒化 kickedOut / 冷却 / ws 等全局状态。
        if (gen !== connGen) return;
        ws = null;
        var code = ev ? (Number(ev.code) || 0) : 0;
        var reason = (ev && ev.reason) ? String(ev.reason) : '';
        lastCloseCode = code; lastCloseReason = reason;
        if (code === 4001 && gotReplaced) {
          // 已在 replaced 帧中置 kickedOut / 进入 60 秒冷却 / 提示；此处只清理本连接，不重复置态、不重复提示。
          closeAllPeers();
          joinedThisSocket = false;
          return;
        }
        // 4003 NOT_PAIRED：错误帧已经让页面显示授权码；这不是被踢/房间关闭，手机授权后由
        // ui47boot/auth-panel 主动重连。这里直接收掉连接，避免宿主误报“设备已被管理员断开”。
        if (code === 4003 && /not[\s_-]*paired/i.test(reason)) {
          closeAllPeers();
          joinedThisSocket = false;
          return;
        }
        // 关闭码语义三端统一：4003 房间关闭/被踢、1013 房间满，均为终止态。
        var closedInfo = null;
        if (code === 4001) {
          // 静默替换（同 id 15 秒内重连，服务端不发 replaced 帧直接关旧连接）：
          // 只清理本连接，不置 kickedOut、不进冷却、不弹提示，允许按退避立即重连。
          closedInfo = null;
        } else if (code === 4003) {
          var roomClosed = /room\s*closed/i.test(reason);
          closedInfo = {
            event: roomClosed ? 'room-closed' : 'blocked',
            code: code,
            reason: roomClosed ? '房间已被管理员关闭' : '设备已被管理员断开'
          };
        } else if (code === 4004) {
          closedInfo = {
            event: 'link-denied', code: code,
            reason: reason === 'BAD_KEY' ? '房间 key 不正确' : (reason === 'ROOM_NOT_FOUND' ? '房间不存在或已过期' : '进房被拒绝')
          };
        } else if (code === 4009) {
          closedInfo = { event: 'client-outdated', code: code, reason: '客户端版本过旧（需 ≥5.0.0）' };
        } else if (code === 1013) {
          closedInfo = { event: 'room-full', code: code, reason: '房间已满' };
        }
        if (closedInfo) kickedOut = true;
        closeAllPeers();
        if (!manualClose && !closed) {
          if (closedInfo) {
            setStatus(closedInfo.event === 'room-closed' ? 'room-closed' : 'blocked');
            var info = { room: room, code: code, reason: closedInfo.reason, event: closedInfo.event };
            emit('kicked', info);
            emit(closedInfo.event, info);
          } else {
            // 静默断连（无 replaced 帧，服务端 15 秒内替换）：允许立即自动重连，不提示、不进冷却。
            setStatus('offline');
            emit('disconnected', { room: room, code: code, reason: reason, endpoint: endpoint });
            var rotated = !joinedThisSocket && rotateEndpoint();
            if (autoReconnect) scheduleReconnect(rotated ? 400 : undefined);
          }
        }
        joinedThisSocket = false;
      };
    }

    function scheduleReconnect(minWaitMs) {
      if (closed || manualClose || kickedOut) return;
      // 顶号冷却期：只允许展示倒计时，不允许自动重试。
      if (replacedUntil > Date.now()) return;
      attempts++;
      if (attempts > 10) { emit('error', { type: 'reconnect-giveup', code: lastCloseCode, reason: lastCloseReason }); return; }
      var wait = Math.min(1000 * Math.pow(1.7, attempts), 15000);
      if (minWaitMs) wait = Math.max(wait, Math.min(Number(minWaitMs) || 0, 3600000));
      reconnectTimer = setTimeout(function () { log('reconnect', attempts); connect(); }, wait);
    }

    function take(data) {
      return typeof data === 'string' ? data : JSON.stringify(data);
    }
    function sendTo(pid, data) {
      var p = peers[pid];
      if (!p) return false;
      var text = take(data);
      // N10：发送前按通道口径校验单条字节（文本/二进制均 8 MiB = 8388608；离线库大文件由页面层
      // 切成 16 KiB 分片，单条消息不超过本闸门）；超限回明确错误，不静默排队。
      var textBytes = utf8Bytes(text).length;
      if (textBytes > MAX_DC_BYTES) {
        emit('queue-full', { peerId: pid, kind: 'text-too-large', bytes: textBytes, limit: MAX_DC_BYTES });
        return false;
      }
      if (p.dc && p.dc.readyState === 'open') {
        // P2P 大响应背压：调用方（页面 sendPeerWait）先看 bufferedAmount 高水位再发；
        // 这里再兜底捕获 dc.send 抛出的缓冲满异常，返回 false 让调用方重试，而不是把异常抛给上层。
        try { p.dc.send(text); return true; } catch (e) { return false; }
      }
      if (p.queue.length < 64) { p.queue.push(text); return false; }
      // C-22：文本队列满不再静默丢包，向外抛 queue-full 由调用方决定降级/重发。
      emit('queue-full', { peerId: pid, kind: 'text', queued: p.queue.length });
      return false;
    }
    function send(data) {
      var ids = Object.keys(peers);
      if (!ids.length) return false;
      // hub 模式保留旧行为：send 发给全部已连接手机。
      if (mode === 'hub') return broadcast(data);
      return sendTo(ids[0], data);
    }
    function broadcast(data) {
      var ok = false;
      Object.keys(peers).forEach(function (pid) { ok = sendTo(pid, data) || ok; });
      return ok;
    }
    function sendBinary(pid, buf) {
      if (buf === undefined || (pid && (pid instanceof ArrayBuffer || ArrayBuffer.isView(pid)))) {
        buf = pid; pid = Object.keys(peers)[0];
      }
      var p = peers[pid];
      var bufLen = buf instanceof ArrayBuffer ? buf.byteLength : (ArrayBuffer.isView(buf) ? buf.byteLength : 0);
      // N10：二进制单条同样按 8MB 封顶；超限回明确错误，不进排队队列。
      if (bufLen > MAX_DC_BYTES) {
        emit('queue-full', { peerId: pid, kind: 'binary-too-large', bytes: bufLen, limit: MAX_DC_BYTES });
        return false;
      }
      if (p && p.dc && p.dc.readyState === 'open') { p.dc.send(buf); return true; }
      // C-22：非 open 状态下二进制也进排队队列（上限 32 帧），通道打开后随文本一并排空。
      if (p) {
        if (p.binQueue.length < 32) { p.binQueue.push(buf); return false; }
        emit('queue-full', { peerId: pid, kind: 'binary', queued: p.binQueue.length });
      }
      return false;
    }

    function close() {
      closed = true; manualClose = true;
      clearTimeout(reconnectTimer);
      // N19：内部 close 路径统一清理心跳 interval，避免异常关闭后定时器空转。
      clearInterval(heartbeat);
      closeAllPeers();
      if (ws) { try { wsSend({ t: 'bye' }); ws.close(); } catch (e) {} ws = null; }
      setStatus('closed');
      emit('close', { room: room, manual: true });
    }

    var heartbeat = setInterval(function () {
      if (ws && ws.readyState === 1) {
        if (lastSigPongAt && Date.now() - lastSigPongAt > 75000) {
          try { ws.close(); } catch (e) {}
          return;
        }
        wsSend({ t: 'ping' });
      }
      // 手机侧 25s 会发一次应用层心跳；PC 以前只回 pong、不主动发，
      // 手机切后台/网络假死时 PC 这边无法感知。现在两端同一套周期与超时。
      Object.keys(peers).forEach(function (pid) {
        var p = peers[pid];
        if (!p || !p.dc || p.dc.readyState !== 'open') return;
        if (p.lastPongAt && Date.now() - p.lastPongAt > 45000) {
          emit('dc-timeout', { peerId: pid, age: Date.now() - p.lastPongAt });
          try { p.dc.close(); } catch (e) {}
          return;
        }
        p.lastPingAt = Date.now();
        try { p.dc.send('__wasabi_ping__'); } catch (e) {}
      });
    }, 25000);

    var api = {
      room: room,
      role: 'pc',
      mode: mode,
      peerId: myPeerId,
      deviceId: deviceId,
      connect: connect,
      reconnect: function () {
        if (closed) return api;
        manualClose = false;
        kickedOut = false;
        attempts = 0;
        clearTimeout(reconnectTimer);
        connect();
        return api;
      },
      endpoint: function () { return endpoint; },
      endpoints: function () { return endpoints.slice(); },
      version: CLIENT_VERSION,
      get room() { return room; },
      get key() { return key; },
      get action() { return action; },
      close: function () { clearInterval(heartbeat); close(); },
      send: send,
      sendTo: sendTo,
      broadcast: broadcast,
      sendBinary: sendBinary,
      closePeer: closePeer,
      restart: restart,
      restartAll: restartAll,
      iceServers: function () { return iceServers.slice(); },
      secureInfo: function () {
        return { mode: 'p256', nodeId: myPeerId, handshake: 'server-verified-claim' };
      },
      replacedCooldownRemaining: function () { return Math.max(0, Math.ceil((replacedUntil - Date.now()) / 1000)); },
      peers: function () { return Object.keys(peers); },
      peer: function (pid) { return peers[pid] ? peers[pid].dc : null; },
      peerInfo: function (pid) { var p = peers[pid]; return p ? { state: p.state, connected: !!(p.dc && p.dc.readyState === 'open'), deviceId: p.deviceId || '' } : null; },
      // 当前 DataChannel 待发送字节数（bufferedAmount）；通道未开/不存在返回 0。页面据此做大响应高水位背压。
      bufferedAmount: function (pid) {
        var p = peers[pid];
        try { return (p && p.dc && p.dc.readyState === 'open') ? (Number(p.dc.bufferedAmount) || 0) : 0; } catch (e) { return 0; }
      },
      // 20261228：对端 SCTP 单条消息上限（字节）；读不到返回 0，由页面回落 16 KiB 分片。
      maxMessageSize: function (pid) {
        var p = peers[pid];
        try { return (p && p.pc && p.pc.sctp) ? (Number(p.pc.sctp.maxMessageSize) || 0) : 0; } catch (e) { return 0; }
      },
      on: on,
      off: off,
      state: function () { return status; },
      isConnected: function () { return connectedPeers().length > 0; },
      get pc() { var k = Object.keys(peers)[0]; return k ? peers[k].pc : null; },
      get channel() { var k = Object.keys(peers)[0]; return k ? peers[k].dc : null; }
    };

    if (options.autoConnect !== false) connect();
    // 登记当前实例到全局桥：PC 弹窗 boot 层经 __link47Reconnect 主动重连（reconnect() 清零退避计数）
    activeLinkApi = api;
    try { window.__link47Reconnect = function () { try { return activeLinkApi ? activeLinkApi.reconnect() : null; } catch (e) { return null; } }; } catch (eR) {}
    return api;
  }

  // 4.6：公开 API 不导出任何内部 magic / 密钥；仅暴露版本、端点表与非敏感工具函数。
  // 兜底：实例尚未登记时桥接函数为空操作；create() 会覆盖为真实实例 reconnect()。
  try { window.__link47Reconnect = window.__link47Reconnect || function () { try { return activeLinkApi ? activeLinkApi.reconnect() : null; } catch (e) { return null; } }; } catch (eR) {}

  return {
    create: create,
    genRoom: genRoom,
    genPeerId: genPeerId,
    version: CLIENT_VERSION,
    maxRoomPeers: MAX_ROOM_PEERS,
    endpoints: LINK_ENDPOINTS.slice(),
    normalizeEndpoint: normalizeEndpoint,
    normalizeRoom: normalizeRoom,
    isValidRoom: isValidRoom,
    normalizeKey: normalizeKey,
    isValidKey: isValidKey,
    genDeviceId: genDeviceId,
    normalizeDeviceId: normalizeDeviceId,
    isValidDeviceId: isValidDeviceId,
    formatDeviceId: formatDeviceId,
    linkErrHint: linkErrHint
  };
});
