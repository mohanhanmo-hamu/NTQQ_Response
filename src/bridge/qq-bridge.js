/**
 * NTQQ <-> QQToastTray Bridge (qq-bridge.js v9)
 *
 * Improvements in v9 (v1.3.0):
 *  - Fixes unopened QQ chat window missing messages:
 *      * Removes erroneous `!isActiveEvent` drop for group chats (`chatType === 2`);
 *        uses accurate DND tracking from GroupService, RecentContactService (kernel listener),
 *        on-demand group detail queries, and native Notification fallback confirmation.
 *      * Parses NTQQ native `Notification.toastXml` for exact peerUid/peerUin/chatType/launchUrl.
 *      * Opens unopened chats directly via NTQQ's `ntqq-notification://externalCommand` protocol
 *        fallback when native click listeners are unavailable.
 *  - Fixes delayed / duplicated / mismatched image previews:
 *      * Event-driven `extractImagePath` wired directly to `onRichMediaDownloadComplete`
 *        (0ms wake-up latency, up to 1200ms smart wait so thumbnails arrive with the toast).
 *      * Magic-byte image validation (JPEG/PNG/GIF/WEBP/BMP) filters out videos/voices/files.
 *      * Strict `msgId`-scoped, deduplicated `isImageUpdate` with accurate `chatType` and `hasImage`.
 *  - Instant quick-reply & jump-to-chat dispatch via HTTP long-polling (`/poll?wait=1`).
 *  - Expanded message element formatting & multi-line reply `\n` normalization.
 */

(function () {
  try {
    const argvStr = (process.argv || []).join(' ');
    if (argvStr.includes('--type=')) {
      return;
    }

    // Guard against double-loading if both qqt.js and legacy qqtoast.js ever trigger
    if (global.__NTQQ_RESPONSE_BRIDGE_LOADED__) {
      return;
    }
    global.__NTQQ_RESPONSE_BRIDGE_LOADED__ = true;

    const http = require('http');
    const fs = require('fs');
    const path = require('path');
    const Module = require('module');

    const BRIDGE_VERSION = '10';
    const DEFAULT_PORT = 39876;
    const LOG_FILE = path.join(__dirname, 'bridge-debug.log');
    const LOG_BACKUP_FILE = path.join(__dirname, 'bridge-debug.log.1');
    const LOG_MAX_BYTES = 512 * 1024;
    const CONFIG_FILE = path.join(__dirname, 'config.json');
    const EXIT_FLAG_FILE = path.join(__dirname, 'tray-exit.flag');
    const BRIDGE_START_MS = Date.now();
    const LOADER_STATUS = String(process.env.QQTOAST_LOADER_STATUS || 'legacy');

    function detectRunningQQVersion() {
      try {
        const resPath = process.resourcesPath || '';
        if (resPath) {
          const verDir = path.basename(path.dirname(resPath));
          if (/^\d+\.\d+/.test(verDir)) return verDir;
        }
        const exeDir = path.basename(path.dirname(process.execPath || ''));
        if (/^\d+\.\d+/.test(exeDir)) return exeDir;
      } catch (e) {}
      return 'unknown';
    }
    const RUNNING_QQ_VERSION = detectRunningQQVersion();

    // ---------------------------------------------------------------------
    // Config & rotating privacy-safe logger
    // ---------------------------------------------------------------------
    let cachedConfig = null;
    let cachedConfigAt = 0;

    function readConfigSafely(forceFresh) {
      const now = Date.now();
      if (!forceFresh && cachedConfig && (now - cachedConfigAt) < 2000) {
        return cachedConfig;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!fs.existsSync(CONFIG_FILE)) return cachedConfig;
          let raw = fs.readFileSync(CONFIG_FILE, 'utf8');
          if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
          raw = raw.replace(/^\uFEFF/, '').trim();
          if (!raw) continue;
          cachedConfig = JSON.parse(raw);
          cachedConfigAt = now;
          return cachedConfig;
        } catch (e) {}
      }
      return cachedConfig;
    }

    function getConfigValue(name, defaultValue, forceFresh) {
      const cfg = readConfigSafely(forceFresh);
      if (cfg && typeof cfg === 'object') {
        const key = Object.keys(cfg).find(k => String(k).toLowerCase() === name.toLowerCase());
        if (key !== undefined && cfg[key] !== undefined && cfg[key] !== null) {
          return cfg[key];
        }
      }
      return defaultValue;
    }

    function getTrayPort() {
      const p = Number(getConfigValue('LocalPort', DEFAULT_PORT, false));
      return (p >= 1024 && p <= 65535) ? p : DEFAULT_PORT;
    }

    function getAuthToken() {
      return String(getConfigValue('AuthToken', '', false) || '');
    }

    function isVerboseLog() {
      return getConfigValue('VerboseLog', false, false) === true;
    }

    let logWriteCount = 0;
    function rotateLogIfNeeded() {
      try {
        if (!fs.existsSync(LOG_FILE)) return;
        const st = fs.statSync(LOG_FILE);
        if (st.size >= LOG_MAX_BYTES) {
          try { if (fs.existsSync(LOG_BACKUP_FILE)) fs.unlinkSync(LOG_BACKUP_FILE); } catch (e) {}
          fs.renameSync(LOG_FILE, LOG_BACKUP_FILE);
        }
      } catch (e) {}
    }

    function log(...args) {
      try {
        logWriteCount++;
        if (logWriteCount === 1 || logWriteCount % 50 === 0) {
          rotateLogIfNeeded();
        }
        const line = `[${new Date().toISOString()}] [PID:${process.pid}] ` + args.map(a => {
          if (typeof a === 'object') {
            try { return JSON.stringify(a); } catch { return String(a); }
          }
          return String(a);
        }).join(' ') + '\n';
        fs.appendFileSync(LOG_FILE, line, 'utf8');
      } catch (e) {}
    }

    log(`=== qq-bridge.js v${BRIDGE_VERSION} initialized | QQ=${RUNNING_QQ_VERSION} | loader=${LOADER_STATUS} ===`);

    // ---------------------------------------------------------------------
    // Bounded Map helper & kernel state
    // ---------------------------------------------------------------------
    function setBounded(map, key, value, maxSize) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      if (map.size > maxSize) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
      }
    }

    let wrapperApi = null;
    let sessionInstance = null;
    let msgServiceInstance = null;
    let buddyServiceInstance = null;
    let groupServiceInstance = null;
    let profileServiceInstance = null;
    let recentContactServiceInstance = null;
    let avatarServiceInstance = null;
    let kernelListenerId = null;
    let keptListenerRef = null;
    let recentListenerId = null;
    let keptRecentListenerRef = null;
    let groupListenerId = null;
    let keptGroupListenerRef = null;
    let selfUid = '';
    let selfUin = '';

    const seenMsgIds = new Set();
    const inFlightMsgIds = new Set();
    const processedCmdIds = new Set();
    const lastKernelNotifyAtByPeer = new Map();
    const inFlightNotifyPeers = new Map();
    const contactNameCache = new Map();
    const peerUinCache = new Map();
    const avatarPathCache = new Map();
    const dndPeerMap = new Map();
    const launchUrlCache = new Map();
    let lastMsgMeta = { peerUid: '', peerName: '', at: 0 };

    // Event-driven media download coordination
    const completedMediaCache = new Map();    // msgId -> { filePath, ts }
    const pendingMediaResolvers = new Map();  // msgId -> [resolveFn, ...]
    const awaitingAsyncImageMsgs = new Map(); // msgId -> { chatType, peerUid, peerName, senderUid, senderName, avatarPath, ts }

    // Short buffer for unopened group chats whose DND state is still unknown
    const pendingUnknownGroupMsgs = new Map(); // peerUid -> [{ msg, sourceTag, receivedAt }, ...]

    // ---------------------------------------------------------------------
    // Local HTTP IPC with Tray
    // ---------------------------------------------------------------------
    function buildAuthHeaders(extra) {
      const headers = Object.assign({}, extra || {});
      const token = getAuthToken();
      if (token) {
        headers['X-Auth-Token'] = token;
      }
      return headers;
    }

    function postToTray(endpoint, payload) {
      try {
        const data = Buffer.from(JSON.stringify(payload), 'utf8');
        const req = http.request({
          hostname: '127.0.0.1',
          port: getTrayPort(),
          path: endpoint,
          method: 'POST',
          headers: buildAuthHeaders({
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': data.length
          }),
          timeout: 2000
        }, (res) => {
          if (res && res.statusCode === 200) {
            lastTrayAliveMs = Date.now();
          }
          res.resume();
        });
        req.on('error', () => {});
        req.write(data);
        req.end();
      } catch (e) {}
    }

    // ---------------------------------------------------------------------
    // Rich media validation & event-driven image extraction
    // ---------------------------------------------------------------------
    function isValidImageFile(filePath) {
      if (!filePath || typeof filePath !== 'string') return false;
      try {
        if (!fs.existsSync(filePath)) return false;
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size < 16) return false;

        const fd = fs.openSync(filePath, 'r');
        try {
          const buf = Buffer.alloc(12);
          const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
          if (bytesRead < 4) return false;
          // JPEG: FF D8 FF
          if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
          // PNG: 89 50 4E 47
          if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
          // GIF: 47 49 46 38
          if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
          // BMP: 42 4D
          if (buf[0] === 0x42 && buf[1] === 0x4D) return true;
          // WEBP: RIFF....WEBP
          if (bytesRead >= 12 &&
              buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
              buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
            return true;
          }
          return false;
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        return false;
      }
    }

    function findValidLocalPath(pic) {
      if (!pic) return '';
      if (pic.sourcePath && isValidImageFile(pic.sourcePath)) {
        return pic.sourcePath;
      }
      if (pic.thumbPath) {
        let values = [];
        if (pic.thumbPath instanceof Map) {
          values = Array.from(pic.thumbPath.values());
        } else if (typeof pic.thumbPath === 'object') {
          values = Object.values(pic.thumbPath);
        }
        for (const p of values) {
          if (isValidImageFile(p)) {
            return p;
          }
        }
      }
      return '';
    }

    function getCachedMediaPath(msgIdStr) {
      if (!msgIdStr) return '';
      const rec = completedMediaCache.get(msgIdStr);
      if (!rec) return '';
      if (Date.now() - rec.ts > 30000) {
        completedMediaCache.delete(msgIdStr);
        return '';
      }
      return isValidImageFile(rec.filePath) ? rec.filePath : '';
    }

    function handleRichMediaDownloadComplete(notifyInfo) {
      try {
        if (!notifyInfo || !notifyInfo.filePath) return;
        const msgIdStr = String(notifyInfo.msgId || '');
        const filePath = String(notifyInfo.filePath || '');
        if (!msgIdStr || !isValidImageFile(filePath)) return;

        setBounded(completedMediaCache, msgIdStr, { filePath, ts: Date.now() }, 200);

        // 1. Immediately wake up any extractImagePath() currently waiting on this msgId
        const waiters = pendingMediaResolvers.get(msgIdStr);
        if (waiters && waiters.length > 0) {
          pendingMediaResolvers.delete(msgIdStr);
          for (const resolve of waiters) {
            try { resolve(filePath); } catch (e) {}
          }
          return;
        }

        // 2. Otherwise, ONLY push a single deduplicated async image update if we previously
        //    notified Tray about THIS exact msgId without an image (and within 12s).
        const awaiting = awaitingAsyncImageMsgs.get(msgIdStr);
        if (awaiting) {
          awaitingAsyncImageMsgs.delete(msgIdStr);
          if (Date.now() - awaiting.ts <= 12000) {
            log(`Async image ready (event) for msgId=${msgIdStr}`);
            postToTray('/notify', {
              msgId: msgIdStr,
              chatType: awaiting.chatType,
              peerUid: awaiting.peerUid,
              peerName: awaiting.peerName,
              senderUid: awaiting.senderUid,
              senderName: awaiting.senderName,
              content: '',
              avatarPath: awaiting.avatarPath,
              imagePath: filePath,
              isImageUpdate: true,
              hasImage: true
            });
          }
        }
      } catch (e) {}
    }

    function extractImagePath(picElement, msg, el) {
      return new Promise((resolve) => {
        if (!picElement) return resolve('');
        const msgIdStr = String((msg && msg.msgId) || '');

        let p = findValidLocalPath(picElement) || getCachedMediaPath(msgIdStr);
        if (p) return resolve(p);

        if (!msgServiceInstance || typeof msgServiceInstance.downloadRichMedia !== 'function') {
          return resolve('');
        }

        let settled = false;
        let timeoutHandle = null;
        let pollHandle = null;

        const finish = (resultPath) => {
          if (settled) return;
          settled = true;
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (pollHandle) clearInterval(pollHandle);
          if (msgIdStr && pendingMediaResolvers.has(msgIdStr)) {
            const list = pendingMediaResolvers.get(msgIdStr).filter(fn => fn !== finish);
            if (list.length > 0) pendingMediaResolvers.set(msgIdStr, list);
            else pendingMediaResolvers.delete(msgIdStr);
          }
          resolve(resultPath || '');
        };

        if (msgIdStr) {
          const list = pendingMediaResolvers.get(msgIdStr) || [];
          list.push(finish);
          pendingMediaResolvers.set(msgIdStr, list);
        }

        try {
          msgServiceInstance.downloadRichMedia({
            peerUid: String(msg.peerUid || ''),
            chatType: Number(msg.chatType || 1),
            msgId: msgIdStr || '0',
            elementId: String((el && el.elementId) || '0'),
            downloadType: 2, // 2 = thumb, 1 = original
            thumbSize: 0,
            filePath: '',
            fileModelId: '0',
            downSourceType: 0,
            triggerType: 1
          });
        } catch (err) {
          log('downloadRichMedia error:', err.message);
        }

        // Fast fallback local-file check in case kernel writes file without firing callback
        pollHandle = setInterval(() => {
          const localPath = findValidLocalPath(picElement) || getCachedMediaPath(msgIdStr);
          if (localPath) finish(localPath);
        }, 80);

        // Wait up to 1200ms so thumbnails almost always appear WITH the toast instead of delayed
        timeoutHandle = setTimeout(() => {
          const finalPath = findValidLocalPath(picElement) || getCachedMediaPath(msgIdStr);
          finish(finalPath);
        }, 1200);
      });
    }

    function formatElements(elements) {
      if (!Array.isArray(elements)) return { text: '', isAtMe: false };
      const parts = [];
      let isAtMe = false;

      for (const el of elements) {
        if (!el) continue;
        if (el.textElement) {
          if (el.textElement.content) {
            parts.push(el.textElement.content);
          }
          const atType = Number(el.textElement.atType || 0);
          const atNtUid = String(el.textElement.atNtUid || '');
          const atUid = String(el.textElement.atUid || '');
          if (atType === 1) {
            isAtMe = true;
          } else if (atType === 2 && ((selfUid && atNtUid === selfUid) || (selfUin && atUid === String(selfUin)))) {
            isAtMe = true;
          }
        } else if (el.picElement) {
          parts.push('[图片]');
        } else if (el.faceElement) {
          parts.push('[表情]');
        } else if (el.pttElement) {
          parts.push('[语音]');
        } else if (el.videoElement) {
          parts.push('[视频]');
        } else if (el.fileElement) {
          parts.push(`[文件: ${el.fileElement.fileName || ''}]`);
        } else if (el.replyElement) {
          parts.push('[回复] ');
          if (selfUid && el.replyElement.senderUid === selfUid) {
            isAtMe = true;
          }
        } else if (el.arkElement) {
          parts.push('[卡片消息]');
        } else if (el.marketFaceElement) {
          parts.push(el.marketFaceElement.faceName || '[表情]');
        } else if (el.multiForwardMsgElement) {
          parts.push('[聊天记录]');
        } else if (el.walletElement) {
          parts.push('[红包]');
        } else if (el.markdownElement) {
          parts.push(el.markdownElement.content ? String(el.markdownElement.content).slice(0, 80) : '[Markdown消息]');
        } else if (el.structLongMsgElement) {
          parts.push('[长消息]');
        } else if (el.avRecordElement) {
          parts.push('[音视频通话]');
        } else if (el.liveGiftElement) {
          parts.push('[礼物]');
        } else if (el.proclamationElement) {
          parts.push('[群公告]');
        } else if (el.faceBubbleElement) {
          parts.push('[表情]');
        }
      }
      return { text: parts.join('').trim(), isAtMe };
    }

    async function resolveContactName(chatType, peerUid, senderUid, msg) {
      let sName = msg.sendRemarkName || msg.sendMemberName || msg.sendNickName || contactNameCache.get(senderUid) || '';
      let pName = msg.peerName || contactNameCache.get(peerUid) || '';

      if (chatType === 2 && !pName && groupServiceInstance) {
        try {
          if (typeof groupServiceInstance.batchQueryCachedGroupDetailInfo === 'function') {
            const res = await groupServiceInstance.batchQueryCachedGroupDetailInfo([peerUid]);
            processGroupInfoResult(res);
            pName = contactNameCache.get(peerUid) || '';
          }
        } catch (e) {}
      }

      if (!sName && senderUid) {
        try {
          if (buddyServiceInstance) {
            if (typeof buddyServiceInstance.getBuddyRemark === 'function') {
              const r = await buddyServiceInstance.getBuddyRemark([senderUid]);
              if (r && r instanceof Map && r.get(senderUid)) sName = r.get(senderUid);
              else if (r && typeof r === 'object' && r[senderUid]) sName = r[senderUid];
            }
            if (!sName && typeof buddyServiceInstance.getBuddyNick === 'function') {
              const n = await buddyServiceInstance.getBuddyNick([senderUid]);
              if (n && n instanceof Map && n.get(senderUid)) sName = n.get(senderUid);
              else if (n && typeof n === 'object' && n[senderUid]) sName = n[senderUid];
            }
          }
        } catch (e) {}
      }

      if (!sName && senderUid && profileServiceInstance) {
        try {
          if (typeof profileServiceInstance.getCoreAndBaseInfo === 'function') {
            const infoMap = await profileServiceInstance.getCoreAndBaseInfo('nodeStore', [senderUid]);
            if (infoMap && infoMap instanceof Map && infoMap.get(senderUid)) {
              const info = infoMap.get(senderUid);
              sName = (info.coreInfo && (info.coreInfo.remark || info.coreInfo.nick)) || '';
            }
          }
        } catch (e) {}
      }

      if (sName && senderUid) setBounded(contactNameCache, senderUid, sName, 2000);
      if (pName && peerUid) setBounded(contactNameCache, peerUid, pName, 2000);

      if (chatType === 1) {
        const finalName = sName || pName || contactNameCache.get(peerUid) || (msg.senderUin ? String(msg.senderUin) : 'QQ好友');
        if (finalName !== 'QQ好友') setBounded(contactNameCache, peerUid, finalName, 2000);
        return { senderName: finalName, peerName: finalName };
      } else {
        return {
          senderName: sName || (msg.senderUin ? String(msg.senderUin) : '群成员'),
          peerName: pName || peerUid
        };
      }
    }

    // ---------------------------------------------------------------------
    // Group DND on-demand lookup & unknown-group buffer
    // ---------------------------------------------------------------------
    function processGroupInfoResult(res) {
      if (!res) return;
      if (Array.isArray(res)) {
        processGroupList(res);
      } else if (res instanceof Map) {
        processGroupList(Array.from(res.values()));
      } else if (typeof res === 'object') {
        if (Array.isArray(res.groupList)) processGroupList(res.groupList);
        if (Array.isArray(res.detailList)) processGroupList(res.detailList);
        if (res.groupDetailInfo) processGroupList([res.groupDetailInfo]);
        if (res.groupCode) processGroupList([res]);
        if (res.result && typeof res.result === 'object') {
          if (Array.isArray(res.result)) processGroupList(res.result);
          else if (res.result instanceof Map) processGroupList(Array.from(res.result.values()));
        }
      }
    }

    async function resolveGroupDndStatus(peerUid) {
      if (dndPeerMap.has(peerUid)) return dndPeerMap.get(peerUid);
      if (!groupServiceInstance) return undefined;

      try {
        if (typeof groupServiceInstance.batchQueryCachedGroupDetailInfo === 'function') {
          const res = await groupServiceInstance.batchQueryCachedGroupDetailInfo([peerUid]);
          processGroupInfoResult(res);
          if (dndPeerMap.has(peerUid)) return dndPeerMap.get(peerUid);
        }
      } catch (e) {}

      try {
        if (typeof groupServiceInstance.getGroupDetailInfo === 'function') {
          const res = await groupServiceInstance.getGroupDetailInfo(peerUid, 1);
          processGroupInfoResult(res);
          if (dndPeerMap.has(peerUid)) return dndPeerMap.get(peerUid);
        }
      } catch (e) {}

      try {
        if (typeof groupServiceInstance.getGroupMsgMask === 'function') {
          const maskRes = await groupServiceInstance.getGroupMsgMask();
          processGroupMaskMap(maskRes);
          if (dndPeerMap.has(peerUid)) return dndPeerMap.get(peerUid);
        }
      } catch (e) {}

      return dndPeerMap.get(peerUid);
    }

    function bufferUnknownGroupMsg(peerUid, msg, sourceTag) {
      const now = Date.now();
      const list = pendingUnknownGroupMsgs.get(peerUid) || [];
      const fresh = list.filter(x => now - x.receivedAt < 4000);
      const msgIdStr = String(msg.msgId || '');
      if (!fresh.some(x => String(x.msg.msgId) === msgIdStr)) {
        fresh.push({ msg, sourceTag, receivedAt: now });
      }
      if (fresh.length > 5) fresh.shift();
      pendingUnknownGroupMsgs.set(peerUid, fresh);

      setTimeout(() => {
        const cur = pendingUnknownGroupMsgs.get(peerUid);
        if (!cur) return;
        const remain = cur.filter(x => Date.now() - x.receivedAt < 4000);
        if (remain.length === 0) pendingUnknownGroupMsgs.delete(peerUid);
        else pendingUnknownGroupMsgs.set(peerUid, remain);
      }, 4200);
    }

    function flushUnknownGroupMsgs(peerUid, reasonTag) {
      const list = pendingUnknownGroupMsgs.get(peerUid);
      if (!list || list.length === 0) return;
      pendingUnknownGroupMsgs.delete(peerUid);
      const now = Date.now();
      const valid = list.filter(x => now - x.receivedAt < 4000).map(x => x.msg);
      if (valid.length > 0) {
        log(`Flushing ${valid.length} buffered msg(s) for unopened group ${peerUid} via ${reasonTag}`);
        handleIncomingMsgList(valid, reasonTag, true);
      }
    }

    // ---------------------------------------------------------------------
    // Incoming message pipeline
    // ---------------------------------------------------------------------
    async function handleIncomingMsgList(msgList, sourceTag, isActiveEvent) {
      if (!Array.isArray(msgList)) return;
      const nowSec = Math.floor(Date.now() / 1000);

      for (const msg of msgList) {
        try {
          if (!msg || !msg.msgId) continue;
          const msgIdStr = String(msg.msgId);

          const rawTime = Number(msg.msgTime || 0);
          const msgSec = rawTime > 1e12 ? Math.floor(rawTime / 1000) : rawTime;
          if (msgSec > 0 && Math.abs(nowSec - msgSec) > 90) {
            continue;
          }

          // Ignore self messages
          if (msg.sendType === 1 || msg.isSelf) continue;
          if (selfUid && msg.senderUid === selfUid) continue;
          if (selfUin && String(msg.senderUin) === String(selfUin)) continue;
          if (Number(msg.chatType) === 1 && msg.senderUid && msg.peerUid && msg.senderUid !== msg.peerUid) {
            selfUid = msg.senderUid;
            continue;
          }

          const chatType = Number(msg.chatType || 0);
          if (chatType !== 1 && chatType !== 2 && chatType !== 100) continue;

          const peerUid = String(msg.peerUid || msg.peerUin || '');
          if (!peerUid) continue;

          if (msg.peerUin) setBounded(peerUinCache, peerUid, String(msg.peerUin), 2000);
          if (chatType === 1 && msg.senderUin) setBounded(peerUinCache, peerUid, String(msg.senderUin), 2000);

          const { text: content, isAtMe } = formatElements(msg.elements);
          if (!content) continue;

          if (msg.peerName && peerUid) setBounded(contactNameCache, peerUid, msg.peerName, 2000);
          if ((msg.sendRemarkName || msg.sendNickName) && msg.senderUid) {
            setBounded(contactNameCache, msg.senderUid, msg.sendRemarkName || msg.sendNickName, 2000);
          }

          // Atomic pre-await dedup: prevent concurrent Kernel.onRecvMsg + IPC:onRecvActiveMsg
          // from racing through async DND / image awaits and emitting duplicate notifications.
          if (seenMsgIds.has(msgIdStr) || inFlightMsgIds.has(msgIdStr)) continue;

          // Accurate DND filtering that works EVEN WHEN the QQ chat window is NOT opened:
          //  - Known muted (`dndPeerMap === true`): skip unless @me / reply-to-me.
          //  - Known non-muted (`dndPeerMap === false`): ALWAYS notify, even on `Kernel.onRecvMsg`!
          //  - Unknown group on `!isActiveEvent`: query GroupService on-demand; if still unknown,
          //    briefly buffer so NTQQ's own `onRecvActiveMsg` or native `Notification.show()` confirms it.
          if (!isAtMe) {
            let isDnd = dndPeerMap.get(peerUid);
            if (isDnd === true) {
              continue;
            }
            if (chatType === 2 && !isActiveEvent && isDnd === undefined) {
              isDnd = await resolveGroupDndStatus(peerUid);
              if (isDnd === true) {
                continue;
              }
              if (isDnd === undefined) {
                bufferUnknownGroupMsg(peerUid, msg, sourceTag);
                continue;
              }
            }
          }

          if (seenMsgIds.has(msgIdStr) || inFlightMsgIds.has(msgIdStr)) continue;
          inFlightMsgIds.add(msgIdStr);
          seenMsgIds.add(msgIdStr);
          if (seenMsgIds.size > 500) {
            const first = seenMsgIds.values().next().value;
            seenMsgIds.delete(first);
          }

          inFlightNotifyPeers.set(peerUid, (inFlightNotifyPeers.get(peerUid) || 0) + 1);
          try {
            lastMsgMeta = { peerUid: peerUid, peerName: String(msg.peerName || ''), at: Date.now() };
            associateNativeNotifications(peerUid, lastMsgMeta.peerName, lastMsgMeta.at);

            const { senderName, peerName } = await resolveContactName(chatType, peerUid, String(msg.senderUid || ''), msg);
            lastMsgMeta = { peerUid: peerUid, peerName: peerName || lastMsgMeta.peerName, at: Date.now() };
            associateNativeNotifications(peerUid, lastMsgMeta.peerName, lastMsgMeta.at);

            let avatarPath = avatarPathCache.get(peerUid) || '';
            try {
              if (!avatarPath && avatarServiceInstance) {
                if (chatType === 2 && typeof avatarServiceInstance.getGroupAvatarPath === 'function') {
                  avatarPath = avatarServiceInstance.getGroupAvatarPath(peerUid, 0) || '';
                } else if (typeof avatarServiceInstance.getAvatarPath === 'function') {
                  const targetUid = chatType === 1 ? (msg.senderUid || peerUid) : peerUid;
                  avatarPath = avatarServiceInstance.getAvatarPath(targetUid, 0, false) || '';
                }
                if (avatarPath) setBounded(avatarPathCache, peerUid, avatarPath, 2000);
              }
            } catch (e) {}

            let imagePath = '';
            let hasPicElement = false;
            let pendingPicEl = null;
            if (Array.isArray(msg.elements)) {
              for (const el of msg.elements) {
                if (el && el.picElement) {
                  hasPicElement = true;
                  imagePath = await extractImagePath(el.picElement, msg, el);
                  if (imagePath) {
                    break;
                  } else {
                    pendingPicEl = el;
                  }
                }
              }
            }

            if (isVerboseLog()) {
              log(`Notify (${sourceTag}) [chatType=${chatType}, atMe=${isAtMe}] peer=${peerName}(${peerUid}) img=${imagePath ? 'yes' : (hasPicElement ? 'pending' : 'no')}: ${content}`);
            } else {
              log(`Notify (${sourceTag}) [chatType=${chatType}, atMe=${isAtMe}] peerUid=${peerUid} img=${imagePath ? 'yes' : (hasPicElement ? 'pending' : 'no')} len=${content.length}`);
            }

            // Register in awaitingAsyncImageMsgs BEFORE posting /notify so a fast download callback
            // arriving right after our 1200ms timeout is never missed.
            if (!imagePath && hasPicElement) {
              setBounded(awaitingAsyncImageMsgs, msgIdStr, {
                chatType: chatType,
                peerUid: peerUid,
                peerName: peerName,
                senderUid: String(msg.senderUid || ''),
                senderName: senderName,
                avatarPath: String(avatarPath || ''),
                ts: Date.now()
              }, 60);
            }

            setBounded(lastKernelNotifyAtByPeer, peerUid, Date.now(), 500);

            postToTray('/notify', {
              msgId: msgIdStr,
              chatType: chatType,
              peerUid: peerUid,
              peerName: peerName,
              senderUid: String(msg.senderUid || ''),
              senderName: senderName,
              content: isAtMe && !content.startsWith('[有人@我]') ? `[有人@我] ${content}` : content,
              avatarPath: String(avatarPath || ''),
              imagePath: String(imagePath || ''),
              isImageUpdate: false,
              hasImage: hasPicElement
            });

            // Fallback background watcher only if event-driven callback didn't fire yet
            if (!imagePath && pendingPicEl && pendingPicEl.picElement) {
              const targetPicEl = pendingPicEl.picElement;
              let checkCount = 0;
              const timer = setInterval(() => {
                checkCount++;
                if (!awaitingAsyncImageMsgs.has(msgIdStr)) {
                  clearInterval(timer);
                  return;
                }
                try {
                  const asyncPath = findValidLocalPath(targetPicEl) || getCachedMediaPath(msgIdStr);
                  if (asyncPath) {
                    clearInterval(timer);
                    const meta = awaitingAsyncImageMsgs.get(msgIdStr);
                    awaitingAsyncImageMsgs.delete(msgIdStr);
                    if (meta && Date.now() - meta.ts <= 12000) {
                      log(`Async image ready (poll) for msgId=${msgIdStr}`);
                      postToTray('/notify', {
                        msgId: msgIdStr,
                        chatType: meta.chatType,
                        peerUid: meta.peerUid,
                        peerName: meta.peerName,
                        senderUid: meta.senderUid,
                        senderName: meta.senderName,
                        content: '',
                        avatarPath: meta.avatarPath,
                        imagePath: asyncPath,
                        isImageUpdate: true,
                        hasImage: true
                      });
                    }
                    return;
                  }
                } catch (e) {}
                if (checkCount >= 16) {
                  clearInterval(timer);
                  awaitingAsyncImageMsgs.delete(msgIdStr);
                }
              }, 500);
            }
          } finally {
            inFlightMsgIds.delete(msgIdStr);
            const rem = (inFlightNotifyPeers.get(peerUid) || 1) - 1;
            if (rem <= 0) inFlightNotifyPeers.delete(peerUid);
            else inFlightNotifyPeers.set(peerUid, rem);
          }
        } catch (err) {
          log('Error handling msg item:', err.message);
        }
      }
    }

    // ---------------------------------------------------------------------
    // NTQQ Kernel listeners & DND synchronization
    // ---------------------------------------------------------------------
    function attachCustomMsgListener(svc) {
      if (!svc || kernelListenerId !== null) return;
      try {
        const rawTarget = {
          onRecvMsg(msgList) {
            handleIncomingMsgList(msgList, 'Kernel.onRecvMsg', false);
          },
          onRecvActiveMsg(msgList) {
            handleIncomingMsgList(msgList, 'Kernel.onRecvActiveMsg', true);
          },
          onRichMediaDownloadComplete(notifyInfo) {
            handleRichMediaDownloadComplete(notifyInfo);
          }
        };
        keptListenerRef = new Proxy(rawTarget, {
          get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === 'string' && prop.startsWith('on')) {
              return function (...cbArgs) {
                if (prop === 'onRecvActiveMsg') {
                  handleIncomingMsgList(cbArgs[0], 'KernelProxy.onRecvActiveMsg', true);
                } else if (prop === 'onRecvMsg') {
                  handleIncomingMsgList(cbArgs[0], 'KernelProxy.onRecvMsg', false);
                } else if (prop === 'onRichMediaDownloadComplete') {
                  handleRichMediaDownloadComplete(cbArgs[0]);
                }
              };
            }
            return target[prop];
          },
          has(target, prop) {
            if (typeof prop === 'string' && prop.startsWith('on')) return true;
            return prop in target;
          }
        });

        kernelListenerId = svc.addKernelMsgListener(keptListenerRef);
        log('Registered KernelMsgListener id =', kernelListenerId);
      } catch (e) {
        log('attachCustomMsgListener error:', e.message);
      }
    }

    function processContactList(list, source) {
      if (!Array.isArray(list) || list.length === 0) return;
      for (const c of list) {
        if (!c) continue;
        if (Array.isArray(c.nestedChangedList) && c.nestedChangedList.length > 0) {
          processContactList(c.nestedChangedList, source + '.nested');
        }
        if (!c.peerUid) continue;
        const uid = String(c.peerUid);
        const name = c.remark || c.peerName || c.sendNickName;
        if (name) setBounded(contactNameCache, uid, String(name), 2000);
        if (c.peerUin) setBounded(peerUinCache, uid, String(c.peerUin), 2000);
        if (c.avatarPath) setBounded(avatarPathCache, uid, String(c.avatarPath), 2000);

        const cType = Number(c.chatType || 0);
        const shield = Number(c.shieldFlag || 0);
        // NOTE: In NTQQ, shieldFlag === 1 can mean "normal receive & notify" (same enum as cmdUinMsgMask),
        // so ONLY shield > 1 (or explicit isMsgDisturb / notDisturb / notifiedType === 2) indicates DND!
        if (c.isMsgDisturb === true || c.notDisturb === true || Number(c.notifiedType) === 2) {
          dndPeerMap.set(uid, true);
        } else if (shield > 1) {
          dndPeerMap.set(uid, true);
        } else if (c.isMsgDisturb === false || shield === 1 || (cType === 1 && shield === 0)) {
          // Always update to false so un-muting a chat takes effect immediately
          dndPeerMap.set(uid, false);
        }
      }
    }

    function processGroupMaskMap(maskData) {
      if (!maskData) return;
      const applyMask = (code, maskVal) => {
        if (!code) return;
        const gCode = String(code);
        const mask = Number(maskVal || 0);
        if (mask === 1) {
          dndPeerMap.set(gCode, false);
        } else if (mask > 1) {
          dndPeerMap.set(gCode, true);
        }
      };

      if (maskData instanceof Map) {
        for (const [k, v] of maskData.entries()) {
          applyMask(k, typeof v === 'object' && v !== null ? (v.cmdUinMsgMask || v.msgMask || v.mask) : v);
        }
      } else if (Array.isArray(maskData)) {
        processGroupList(maskData);
      } else if (typeof maskData === 'object') {
        if (maskData.groupMsgMask instanceof Map || typeof maskData.groupMsgMask === 'object') {
          processGroupMaskMap(maskData.groupMsgMask);
        } else if (Array.isArray(maskData.groupList)) {
          processGroupList(maskData.groupList);
        } else {
          for (const k of Object.keys(maskData)) {
            if (/^\d{5,}$/.test(k)) {
              const v = maskData[k];
              applyMask(k, typeof v === 'object' && v !== null ? (v.cmdUinMsgMask || v.msgMask || v.mask) : v);
            }
          }
        }
      }
    }

    function processGroupList(groupList) {
      if (!Array.isArray(groupList) || groupList.length === 0) return;
      for (const g of groupList) {
        if (!g || !g.groupCode) continue;
        const gCode = String(g.groupCode);
        if (g.groupName) setBounded(contactNameCache, gCode, String(g.groupName), 2000);
        if (g.remarkName) setBounded(contactNameCache, gCode, String(g.remarkName), 2000);
        const mask = Number(g.cmdUinMsgMask || g.msgMask || 0);
        if (mask === 1) {
          dndPeerMap.set(gCode, false);
        } else if (mask > 1) {
          dndPeerMap.set(gCode, true);
        }
      }
    }

    function attachRecentContactListener(rcSvc) {
      if (!rcSvc || recentListenerId !== null || typeof rcSvc.addKernelRecentContactListener !== 'function') return;
      try {
        const handleChanged = (arg0, arg1) => {
          const list =
            (Array.isArray(arg0) ? arg0 : null) ||
            (arg0 && Array.isArray(arg0.changedList) ? arg0.changedList : null) ||
            (arg1 && Array.isArray(arg1) ? arg1 : null) ||
            (arg1 && Array.isArray(arg1.changedList) ? arg1.changedList : null);
          if (list) processContactList(list, 'Kernel.RecentContact');
        };
        const target = {
          onRecentContactListChanged(sortedList, changedList) {
            handleChanged(changedList || sortedList);
          },
          onRecentContactListChangedVer2(payload) {
            handleChanged(payload);
          }
        };
        keptRecentListenerRef = new Proxy(target, {
          get(t, prop) {
            if (prop in t) return t[prop];
            if (typeof prop === 'string' && prop.startsWith('on')) {
              return function (...args) {
                if (prop.includes('RecentContact')) {
                  handleChanged(args[1] || args[0]);
                }
              };
            }
            return t[prop];
          },
          has(t, prop) {
            if (typeof prop === 'string' && prop.startsWith('on')) return true;
            return prop in t;
          }
        });
        recentListenerId = rcSvc.addKernelRecentContactListener(keptRecentListenerRef);
        log('Registered KernelRecentContactListener id =', recentListenerId);
      } catch (e) {
        log('attachRecentContactListener err:', e.message);
      }
    }

    function attachGroupListener(gSvc) {
      if (!gSvc || groupListenerId !== null || typeof gSvc.addKernelGroupListener !== 'function') return;
      try {
        const target = {
          onGroupListUpdate(updateType, groupList) {
            processGroupList(groupList);
          },
          onGroupDetailInfoChange(detail) {
            processGroupInfoResult(detail);
          }
        };
        keptGroupListenerRef = new Proxy(target, {
          get(t, prop) {
            if (prop in t) return t[prop];
            if (typeof prop === 'string' && prop.startsWith('on')) {
              return function (...args) {
                if (prop === 'onGroupListUpdate') {
                  processGroupList(args[1] || args[0]);
                } else if (prop === 'onGroupDetailInfoChange') {
                  processGroupInfoResult(args[0]);
                }
              };
            }
            return t[prop];
          },
          has(t, prop) {
            if (typeof prop === 'string' && prop.startsWith('on')) return true;
            return prop in t;
          }
        });
        groupListenerId = gSvc.addKernelGroupListener(keptGroupListenerRef);
        log('Registered KernelGroupListener id =', groupListenerId);
      } catch (e) {
        log('attachGroupListener err:', e.message);
      }
    }

    let lastDndSyncAt = 0;
    async function inspectDndSettings() {
      lastDndSyncAt = Date.now();
      try {
        if (recentContactServiceInstance) {
          if (typeof recentContactServiceInstance.getRecentContactInfos === 'function') {
            const infos = await recentContactServiceInstance.getRecentContactInfos();
            if (infos && Array.isArray(infos.relation)) {
              processContactList(infos.relation, 'getRecentContactInfos.relation');
            } else if (infos && infos.detail && Array.isArray(infos.detail)) {
              processContactList(infos.detail, 'getRecentContactInfos.detail');
            } else if (infos && infos.info && Array.isArray(infos.info.changedList)) {
              processContactList(infos.info.changedList, 'getRecentContactInfos.changedList');
            }
          }
          if (typeof recentContactServiceInstance.getRecentContactListSnapShot === 'function') {
            const snap = await recentContactServiceInstance.getRecentContactListSnapShot(200);
            if (snap && snap.info && Array.isArray(snap.info.changedList)) {
              processContactList(snap.info.changedList, 'getRecentContactListSnapShot');
            }
          }
        }
      } catch (e) {}
      try {
        if (groupServiceInstance) {
          if (typeof groupServiceInstance.getGroupList === 'function') {
            const r1 = await groupServiceInstance.getGroupList(false);
            processGroupInfoResult(r1);
            const r2 = await groupServiceInstance.getGroupList(true);
            processGroupInfoResult(r2);
          }
          if (typeof groupServiceInstance.getGroupMsgMask === 'function') {
            const masks = await groupServiceInstance.getGroupMsgMask();
            processGroupMaskMap(masks);
          }
        }
      } catch (e) {}
    }

    function tryAcquireKernelMsgService() {
      if (msgServiceInstance) return msgServiceInstance;
      if (!wrapperApi || !wrapperApi.NodeIQQNTWrapperSession) return null;

      const S = wrapperApi.NodeIQQNTWrapperSession;
      if (typeof S.getNTWrapperSession !== 'function') return null;

      for (const key of ['nt_1', 'default', '']) {
        try {
          const sess = key === '' ? S.getNTWrapperSession() : S.getNTWrapperSession(key);
          if (sess && typeof sess.getMsgService === 'function') {
            const svc = sess.getMsgService();
            if (svc && typeof svc.sendMsg === 'function') {
              sessionInstance = sess;
              msgServiceInstance = svc;
              try {
                if (typeof sess.getAvatarService === 'function') avatarServiceInstance = sess.getAvatarService();
                if (typeof sess.getBuddyService === 'function') buddyServiceInstance = sess.getBuddyService();
                if (typeof sess.getProfileService === 'function') profileServiceInstance = sess.getProfileService();
                if (typeof sess.getGroupService === 'function') groupServiceInstance = sess.getGroupService();
                if (typeof sess.getRecentContactService === 'function') recentContactServiceInstance = sess.getRecentContactService();
              } catch (e) {}
              log(`Acquired NTQQ kernel session via key=${JSON.stringify(key)}`);
              attachCustomMsgListener(svc);
              if (groupServiceInstance) attachGroupListener(groupServiceInstance);
              if (recentContactServiceInstance) attachRecentContactListener(recentContactServiceInstance);
              inspectDndSettings();
              setTimeout(inspectDndSettings, 3500);
              setTimeout(inspectDndSettings, 10000);
              setTimeout(inspectDndSettings, 30000);
              return svc;
            }
          }
        } catch (e) {}
      }
      return null;
    }

    async function sendReplyMessage(chatType, peerUid, textContent) {
      const normalizedText = String(textContent || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      log(`Sending quick reply -> chatType=${chatType}, peerUid=${peerUid}, len=${normalizedText.length}`);
      const svc = tryAcquireKernelMsgService();
      const peer = {
        chatType: Number(chatType),
        peerUid: String(peerUid),
        guildId: ''
      };
      const elements = [
        {
          elementType: 1,
          elementId: '',
          textElement: {
            content: normalizedText,
            atType: 0,
            atUid: '',
            atTinyId: '',
            atNtUid: ''
          }
        }
      ];

      if (svc && typeof svc.sendMsg === 'function') {
        try {
          const res = await svc.sendMsg('0', peer, elements, new Map());
          if (res && typeof res.result === 'number' && res.result !== 0) {
            log(`sendMsg returned non-zero result=${res.result} errMsg=${res.errMsg || ''}`);
          }
          return true;
        } catch (e1) {
          try {
            const res2 = await svc.sendMsg('0', peer, elements);
            if (res2 && typeof res2.result === 'number' && res2.result !== 0) {
              log(`sendMsg fallback returned result=${res2.result}`);
            }
            return true;
          } catch (e2) {
            log('sendMsg failed:', e2.message);
          }
        }
      }
      return false;
    }

    // Hook wrapper.node loading to capture NTQQ kernel API
    const origDlopen = process.dlopen;
    process.dlopen = function (moduleObj, filename, ...rest) {
      const ret = origDlopen.call(this, moduleObj, filename, ...rest);
      try {
        if (typeof filename === 'string') {
          const base = path.basename(filename).toLowerCase();
          if (base === 'wrapper.node' && moduleObj && moduleObj.exports) {
            wrapperApi = moduleObj.exports;
          }
        }
      } catch (e) {}
      return ret;
    };

    // ---------------------------------------------------------------------
    // Native Electron notification capture, XML parsing & click reuse
    // ---------------------------------------------------------------------
    let lastTrayAliveMs = 0;
    const nativeNotifications = [];

    function decodeXmlEntities(s) {
      return String(s || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
    }

    function parseNtqqToastXml(xml) {
      const out = {
        launchUrl: '',
        peerUid: '',
        peerUin: '',
        peerName: '',
        chatType: 0,
        fuin: '',
        xmlTitle: '',
        xmlBody: '',
        xmlAvatarPath: ''
      };
      if (!xml || typeof xml !== 'string') return out;
      try {
        const mLaunch = xml.match(/launch\s*=\s*"([^"]+)"/i) || xml.match(/launch\s*=\s*'([^']+)'/i);
        if (mLaunch && mLaunch[1]) {
          out.launchUrl = decodeXmlEntities(mLaunch[1]);
          const qIdx = out.launchUrl.indexOf('?');
          if (qIdx >= 0) {
            const query = out.launchUrl.slice(qIdx + 1);
            const pairs = query.split(';');
            for (const pair of pairs) {
              const eq = pair.indexOf('=');
              if (eq <= 0) continue;
              const k = pair.slice(0, eq).trim();
              const v = pair.slice(eq + 1).trim();
              if (k === 'peerUid') out.peerUid = v;
              else if (k === 'peerUin') out.peerUin = v;
              else if (k === 'peerName') out.peerName = v;
              else if (k === 'chatType') out.chatType = Number(v || 0);
              else if (k === 'fuin') out.fuin = v;
            }
          }
        }

        const textMatches = xml.match(/<text[^>]*>([\s\S]*?)<\/text>/gi);
        if (textMatches && textMatches.length > 0) {
          const stripTag = (s) => decodeXmlEntities(String(s || '').replace(/^<text[^>]*>/i, '').replace(/<\/text>$/i, '')).trim();
          out.xmlTitle = stripTag(textMatches[0]);
          if (textMatches.length > 1) {
            out.xmlBody = stripTag(textMatches[1]);
          }
        }

        const mImg = xml.match(/<image[^>]*src\s*=\s*"([^"]+)"/i) || xml.match(/<image[^>]*src\s*=\s*'([^']+)'/i);
        if (mImg && mImg[1]) {
          out.xmlAvatarPath = decodeXmlEntities(mImg[1]).trim();
        }
      } catch (e) {}
      return out;
    }

    function associateNativeNotifications(peerUid, peerName, atMs) {
      if (!peerUid || !atMs) return;
      for (let i = nativeNotifications.length - 1; i >= 0; i--) {
        const rec = nativeNotifications[i];
        if (atMs - rec.ts > 8000) break;
        if (rec.exactFromXml) continue;
        const delta = Math.abs(rec.ts - atMs);
        if (delta > 5000) continue;
        const prevDelta = rec.assocAt ? Math.abs(rec.ts - rec.assocAt) : Infinity;
        if (!rec.peerUid || delta < prevDelta) {
          rec.peerUid = peerUid;
          rec.peerName = peerName || rec.peerName;
          rec.assocAt = atMs;
        }
      }
    }

    function captureNativeNotification(n) {
      try {
        const now = Date.now();
        const parsed = parseNtqqToastXml(n && n.toastXml ? String(n.toastXml) : '');
        const recentMsg = (now - lastMsgMeta.at < 3000) ? lastMsgMeta : null;

        const exactPeerUid = parsed.peerUid || '';
        const peerUid = exactPeerUid || (recentMsg ? recentMsg.peerUid : '');
        const peerName = parsed.xmlTitle || parsed.peerName || (recentMsg ? recentMsg.peerName : '');

        if (parsed.fuin && !selfUin) selfUin = parsed.fuin;
        if (peerUid && parsed.peerUin) setBounded(peerUinCache, peerUid, parsed.peerUin, 2000);
        if (peerUid && peerName && !contactNameCache.has(peerUid)) {
          setBounded(contactNameCache, peerUid, peerName, 2000);
        }
        if (peerUid && parsed.xmlAvatarPath && !avatarPathCache.has(peerUid)) {
          setBounded(avatarPathCache, peerUid, parsed.xmlAvatarPath, 2000);
        }
        if (peerUid && parsed.launchUrl) {
          setBounded(launchUrlCache, peerUid, parsed.launchUrl, 200);
        }

        // NTQQ itself raising a native notification for exactPeerUid is authoritative proof
        // that this friend or group is NOT muted — clear any stale/false DND flag immediately!
        if (exactPeerUid) {
          if (dndPeerMap.get(exactPeerUid) !== false) {
            dndPeerMap.set(exactPeerUid, false);
          }
          if (parsed.chatType === 2) {
            flushUnknownGroupMsgs(exactPeerUid, 'NativeNotifConfirm');
          }

          // Safety net: if Kernel onRecvMsg/onRecvActiveMsg ever missed a message (unopened chat,
          // special element type, or race), forward it directly from NTQQ's own native toastXml!
          const fallbackBodyRaw = parsed.xmlBody || String((n && n.body) || '').trim();
          const cType = parsed.chatType || 1;
          if (fallbackBodyRaw && (cType === 1 || cType === 2 || cType === 100)) {
            const capturedAt = now;
            setTimeout(() => {
              try {
                if ((inFlightNotifyPeers.get(exactPeerUid) || 0) > 0) {
                  return;
                }
                const lastAt = lastKernelNotifyAtByPeer.get(exactPeerUid) || 0;
                if (lastAt >= capturedAt - 1200) {
                  return;
                }
                let pName = parsed.xmlTitle || parsed.peerName || contactNameCache.get(exactPeerUid) || (cType === 2 ? exactPeerUid : 'QQ好友');
                let sName = pName;
                let bodyText = fallbackBodyRaw;
                if (cType === 2) {
                  const mSender = bodyText.match(/^([^：:\r\n]{1,32})[：:]\s*([\s\S]+)$/);
                  if (mSender) {
                    sName = mSender[1].trim();
                    bodyText = mSender[2].trim();
                  } else {
                    sName = '';
                  }
                }
                if (!bodyText) return;
                setBounded(lastKernelNotifyAtByPeer, exactPeerUid, Date.now(), 500);
                log(`Notify (NativeFallback) [chatType=${cType}] peerUid=${exactPeerUid} len=${bodyText.length}`);
                postToTray('/notify', {
                  msgId: `native_${exactPeerUid}_${capturedAt}`,
                  chatType: cType,
                  peerUid: exactPeerUid,
                  peerName: pName,
                  senderUid: '',
                  senderName: sName,
                  content: bodyText,
                  avatarPath: String(parsed.xmlAvatarPath || avatarPathCache.get(exactPeerUid) || ''),
                  imagePath: '',
                  isImageUpdate: false,
                  hasImage: false
                });
              } catch (e) {}
            }, 350);
          }
        }

        const record = {
          ts: now,
          exactFromXml: Boolean(exactPeerUid),
          peerUid: peerUid,
          peerName: peerName,
          launchUrl: parsed.launchUrl || '',
          assocAt: exactPeerUid ? now : (recentMsg ? recentMsg.at : 0),
          title: parsed.xmlTitle || String((n && n.title) || ''),
          body: parsed.xmlBody || String((n && n.body) || ''),
          tag: String((n && n.tag) || ''),
          clickListeners: (n && typeof n.listenerCount === 'function') ? n.listenerCount('click') : -1,
          ref: n
        };
        nativeNotifications.push(record);
        while (nativeNotifications.length > 40) {
          nativeNotifications.shift();
        }
      } catch (e) {}
    }

    function emitNativeNotificationClick(item) {
      if (nativeNotifications.length === 0) return false;

      const peerUid = String((item && item.peerUid) || '');
      const name = String((item && item.peerName) || '').trim();
      const now = Date.now();
      let pick = null;

      if (peerUid) {
        for (let i = nativeNotifications.length - 1; i >= 0; i--) {
          const rec = nativeNotifications[i];
          if (now - rec.ts > 5 * 60 * 1000) continue;
          if (rec.peerUid === peerUid) {
            pick = rec;
            break;
          }
        }
      }

      if (!pick && name) {
        for (let i = nativeNotifications.length - 1; i >= 0; i--) {
          const rec = nativeNotifications[i];
          if (now - rec.ts > 5 * 60 * 1000) continue;
          if (rec.peerName === name ||
              (rec.title && rec.title.indexOf(name) >= 0) ||
              (rec.body && rec.body.indexOf(name) >= 0)) {
            pick = rec;
            break;
          }
        }
      }

      if (!pick) return false;

      try {
        const count = (typeof pick.ref.listenerCount === 'function') ? pick.ref.listenerCount('click') : 0;
        if (count <= 0) return false;
        pick.ref.emit('click', {});
        return true;
      } catch (e) {
        log('emitNativeNotificationClick error:', e.message);
        return false;
      }
    }

    function buildNtqqOpenChatUrl(item) {
      const peerUid = String((item && item.peerUid) || '');
      if (!peerUid) return '';

      const cached = launchUrlCache.get(peerUid);
      if (cached) return cached;

      const chatType = Number((item && item.chatType) || 1);
      const peerUin = peerUinCache.get(peerUid) || (chatType === 2 ? peerUid : '');
      const peerName = String((item && item.peerName) || contactNameCache.get(peerUid) || '').replace(/[;"]/g, '');
      const fuin = String(selfUin || '');
      return `ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUid=${peerUid};peerUin=${peerUin};peerName=${peerName};chatType=${chatType};fuin=${fuin};windowName=MainWindow;scene=aio;`;
    }

    function inspectAndCacheIpcPayload(item) {
      if (!item || typeof item !== 'object') return;
      const cmd = String(item.cmdName || item.callbackId || '');
      const payload = item.payload;

      if (cmd.includes('onRecentContactListChanged') || cmd.includes('onRecentContact')) {
        const list = (payload && payload[0] && payload[0].changedList) || (payload && payload.changedList);
        if (Array.isArray(list)) {
          processContactList(list, 'IPC:' + cmd);
        }
      }

      if (cmd.includes('onGroupListUpdate') || cmd.includes('GroupList')) {
        const gList = (payload && payload[0] && payload[0].groupList) || (payload && payload.groupList) || (payload && payload[1]);
        if (Array.isArray(gList)) {
          processGroupList(gList);
        }
      }

      if (cmd.includes('onRecvActiveMsg')) {
        const msgList = (payload && payload[0] && payload[0].msgList) || (payload && payload.msgList);
        if (Array.isArray(msgList)) {
          handleIncomingMsgList(msgList, 'IPC:' + cmd, true);
        }
      } else if (cmd.includes('onRecvMsg')) {
        const msgList = (payload && payload[0] && payload[0].msgList) || (payload && payload.msgList);
        if (Array.isArray(msgList)) {
          handleIncomingMsgList(msgList, 'IPC:' + cmd, false);
        }
      } else if (cmd.includes('onRichMediaDownloadComplete')) {
        try {
          const info = (payload && payload[0]) || payload;
          handleRichMediaDownloadComplete(info);
        } catch (e) {}
      }
    }

    let electronHooked = false;
    function hookElectronApp(electron) {
      if (electronHooked || !electron || !electron.app) return;
      electronHooked = true;

      try {
        if (electron.Notification && electron.Notification.prototype) {
          const origShow = electron.Notification.prototype.show;
          electron.Notification.prototype.show = function (...args) {
            captureNativeNotification(this);
            if (Date.now() - lastTrayAliveMs < 15000 && getConfigValue('Enabled', true, false) !== false) {
              return;
            }
            return origShow.apply(this, args);
          };
        }
      } catch (e) {}

      electron.app.on('browser-window-created', (event, window) => {
        try {
          const wc = window.webContents;
          if (!wc || wc.__qqToastHooked) return;
          wc.__qqToastHooked = true;

          const origSend = wc.send;
          wc.send = function (channel, ...args) {
            try {
              for (const arg of args) {
                if (!arg || typeof arg !== 'object') continue;
                if (Array.isArray(arg.LocalLoginInfoList) && arg.LocalLoginInfoList[0]) {
                  const first = arg.LocalLoginInfoList[0];
                  if (first.uid && !selfUid) selfUid = first.uid;
                  if (first.uin && !selfUin) selfUin = first.uin;
                }
                const items = Array.isArray(arg) ? arg : [arg];
                for (const item of items) {
                  inspectAndCacheIpcPayload(item);
                }
              }
            } catch (e) {}
            return origSend.apply(this, [channel, ...args]);
          };
        } catch (e) {}
      });
    }

    const origModuleLoad = Module._load;
    Module._load = function (request, parent, isMain) {
      const exported = origModuleLoad.apply(this, arguments);
      try {
        if (request === 'electron' || request === 'electron/main') {
          hookElectronApp(exported);
        }
      } catch (e) {}
      return exported;
    };

    // ---------------------------------------------------------------------
    // Safe main-window & unopened-chat activation
    // ---------------------------------------------------------------------
    function describeWindow(win) {
      try {
        const bounds = win.getBounds ? win.getBounds() : { width: 0, height: 0 };
        let url = '';
        try { url = win.webContents && win.webContents.getURL ? String(win.webContents.getURL() || '') : ''; } catch (e) {}
        return {
          id: win.id,
          width: bounds.width || 0,
          height: bounds.height || 0,
          visible: win.isVisible ? win.isVisible() : false,
          resizable: win.isResizable ? win.isResizable() : false,
          minimizable: win.isMinimizable ? win.isMinimizable() : false,
          url: url
        };
      } catch (e) {
        return { id: -1, width: 0, height: 0, visible: false, resizable: false, minimizable: false, url: '' };
      }
    }

    function pickQQMainWindow(electron) {
      const all = electron.BrowserWindow.getAllWindows().filter(w => w && !(w.isDestroyed && w.isDestroyed()));
      const infos = all.map(win => ({ win: win, info: describeWindow(win) })).filter(x => {
        const i = x.info;
        if (i.width < 600 || i.height < 400) return false;
        if (/devtools/i.test(i.url)) return false;
        return true;
      });

      const isBlankHelper = (url) => /#\/blank/i.test(url) || /chatPoolWin=1/i.test(url);
      const isMainPage = (url) => /#\/main(\/|$)/i.test(url) || /\/main\/message/i.test(url);

      let pool = infos.filter(x => isMainPage(x.info.url) && !isBlankHelper(x.info.url));
      if (pool.length === 0) {
        pool = infos.filter(x => !isBlankHelper(x.info.url));
      }
      if (pool.length === 0) return null;

      pool.sort((a, b) => {
        if (a.info.resizable !== b.info.resizable) return a.info.resizable ? -1 : 1;
        if (a.info.minimizable !== b.info.minimizable) return a.info.minimizable ? -1 : 1;
        return (b.info.width * b.info.height) - (a.info.width * a.info.height);
      });

      return pool[0].win;
    }

    function showMainWindow(win) {
      try {
        if (win.isMinimized && win.isMinimized()) win.restore();
        if (win.show) win.show();
        if (win.focus) win.focus();
        if (win.moveTop) win.moveTop();
        if (win.webContents && win.webContents.focus) win.webContents.focus();
        return true;
      } catch (e) {
        log('showMainWindow error:', e.message);
        return false;
      }
    }

    function repaintQQWindows(electron, win) {
      try {
        const all = electron.webContents.getAllWebContents();
        for (const wc of all) {
          try {
            if (wc && !wc.isDestroyed() && typeof wc.invalidate === 'function') wc.invalidate();
          } catch (e) {}
        }
        if (win && win.webContents && typeof win.webContents.invalidate === 'function') {
          win.webContents.invalidate();
        }
      } catch (e) {}
    }

    function handleOpenChat(item) {
      const nativeClicked = emitNativeNotificationClick(item);
      try {
        let electron = null;
        try { electron = require('electron'); } catch (e) {}

        const ensureQQWindow = (delayMs) => {
          if (!electron || !electron.BrowserWindow || typeof electron.BrowserWindow.getAllWindows !== 'function') return;
          setTimeout(() => {
            try {
              const w = pickQQMainWindow(electron);
              if (!w) return;
              showMainWindow(w);
              repaintQQWindows(electron, w);
              setTimeout(() => { try { repaintQQWindows(electron, w); } catch (e) {} }, 450);
            } catch (e) {}
          }, delayMs);
        };

        if (nativeClicked) {
          log(`openChat via nativeClick -> peerUid=${item && item.peerUid}`);
          ensureQQWindow(550);
          return;
        }

        // Fallback for unopened chats or expired native notification refs:
        // invoke NTQQ's official ntqq-notification:// protocol so QQ restores from tray AND navigates to this peer!
        const protocolUrl = buildNtqqOpenChatUrl(item);
        if (protocolUrl && electron && electron.shell && typeof electron.shell.openExternal === 'function') {
          try {
            log(`openChat via ntqq-notification protocol -> peerUid=${item && item.peerUid}`);
            electron.shell.openExternal(protocolUrl);
            ensureQQWindow(650);
            return;
          } catch (eProto) {
            log('openExternal ntqq-notification fallback error:', eProto.message);
          }
        }

        if (electron && electron.BrowserWindow && typeof electron.BrowserWindow.getAllWindows === 'function') {
          const win = pickQQMainWindow(electron);
          if (win) {
            log(`openChat via mainWindow fallback -> peerUid=${item && item.peerUid}`);
            showMainWindow(win);
            repaintQQWindows(electron, win);
            setTimeout(() => { try { repaintQQWindows(electron, win); } catch (e) {} }, 450);
          }
        }
      } catch (eWin) {
        log('handleOpenChat error:', eWin.message);
      }
    }

    // ---------------------------------------------------------------------
    // Tray auto-launch & low-latency long-polling heartbeat
    // ---------------------------------------------------------------------
    function userQuitTraySinceBridgeStart() {
      try {
        if (!fs.existsSync(EXIT_FLAG_FILE)) return false;
        const raw = fs.readFileSync(EXIT_FLAG_FILE, 'utf8').trim();
        const flagMs = parseInt(raw, 10);
        if (!isNaN(flagMs)) {
          return flagMs > BRIDGE_START_MS;
        }
        return fs.statSync(EXIT_FLAG_FILE).mtimeMs > BRIDGE_START_MS;
      } catch (e) {
        return false;
      }
    }

    let consecutivePollFails = 0;
    let lastTrayLaunchAttemptMs = 0;

    function tryAutoLaunchTray() {
      try {
        if (getConfigValue('FollowQQStartup', true, true) === false) {
          return;
        }
        if (userQuitTraySinceBridgeStart()) {
          return;
        }
        const now = Date.now();
        if (now - lastTrayLaunchAttemptMs < 15000) {
          return;
        }
        lastTrayLaunchAttemptMs = now;

        const trayExePath = path.join(__dirname, 'QQToastTray.exe');
        if (fs.existsSync(trayExePath)) {
          log('Tray not responding; auto-launching QQToastTray.exe');
          const child_process = require('child_process');
          const cp = child_process.spawn(trayExePath, [], {
            cwd: __dirname,
            detached: true,
            stdio: 'ignore',
            windowsHide: false
          });
          cp.unref();
        }
      } catch (e) {
        log('tryAutoLaunchTray error:', e.message);
      }
    }

    let pollLoopActive = false;
    function scheduleNextPoll(delayMs) {
      setTimeout(runPollCycle, delayMs);
    }

    function runPollCycle() {
      if (pollLoopActive) return;
      pollLoopActive = true;

      try {
        if (!msgServiceInstance) {
          tryAcquireKernelMsgService();
        } else if (Date.now() - lastDndSyncAt > 5 * 60 * 1000) {
          inspectDndSettings();
        }

        if (!msgServiceInstance) {
          pollLoopActive = false;
          scheduleNextPoll(1000);
          return;
        }

        const qs =
          `?wait=1` +
          `&qqVersion=${encodeURIComponent(RUNNING_QQ_VERSION)}` +
          `&loader=${encodeURIComponent(LOADER_STATUS)}` +
          `&dndCount=${dndPeerMap.size}` +
          `&bridgeVer=${BRIDGE_VERSION}`;

        let completed = false;
        const finishPoll = (nextDelay) => {
          if (completed) return;
          completed = true;
          pollLoopActive = false;
          scheduleNextPoll(nextDelay);
        };

        const req = http.get({
          hostname: '127.0.0.1',
          port: getTrayPort(),
          path: '/poll' + qs,
          headers: buildAuthHeaders(),
          timeout: 4500
        }, (res) => {
          consecutivePollFails = 0;
          lastTrayAliveMs = Date.now();
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('end', () => {
            try {
              const data = JSON.parse(raw);
              if (data && Array.isArray(data.replies) && data.replies.length > 0) {
                for (const item of data.replies) {
                  const cmdId = item && item.id ? String(item.id) : '';
                  if (cmdId) {
                    if (processedCmdIds.has(cmdId)) continue;
                    processedCmdIds.add(cmdId);
                    if (processedCmdIds.size > 300) {
                      const firstId = processedCmdIds.values().next().value;
                      processedCmdIds.delete(firstId);
                    }
                  }
                  if (item.action === 'openChat') {
                    handleOpenChat(item);
                  } else {
                    sendReplyMessage(item.chatType, item.peerUid, item.content);
                  }
                }
              }
            } catch (e) {}
            // Re-enter long-poll immediately (tiny 50ms breath prevents tight loop on non-long-poll server)
            finishPoll(50);
          });
        });

        req.on('timeout', () => {
          try { req.destroy(); } catch (e) {}
          finishPoll(200);
        });

        req.on('error', () => {
          consecutivePollFails++;
          if (consecutivePollFails >= 2) {
            tryAutoLaunchTray();
          }
          finishPoll(1000);
        });
      } catch (e) {
        pollLoopActive = false;
        scheduleNextPoll(1000);
      }
    }

    scheduleNextPoll(1000);
  } catch (e) {}
})();
