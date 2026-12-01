'use strict';

const baileys = require('@whiskeysockets/baileys');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  Browsers
} = baileys;

const { Boom } = require('@hapi/boom');
const https = require('https');
const pino = require('pino');
const chalk = require('chalk');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const db = require('./lib/database');
let messageHandler;

const SESSION_DIR = path.resolve(config.sessionPath);
const WA_VERSION_CACHE_PATH = path.resolve(process.cwd(), 'wa_connection_fix.json');
const KNOWN_FALLBACK_VERSION = [2, 3000, 1056540418];

const BROWSER_PROFILES = [
  { name: 'macOS Safari', value: Browsers.macOS('Safari') },
  { name: 'Windows Chrome', value: ['Windows', 'Chrome', '145.0.0'] },
  { name: 'Ubuntu Chrome', value: Browsers.ubuntu('Chrome') }
];

if (!fs.existsSync(SESSION_DIR)) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

const logger = pino({ level: 'silent' });
const store = { contacts: {}, messages: {} };
const processedMessages = new Set();

let dbInitialized = false;
let currentSock = null;
let restarting = false;
let reconnectAttempts = 0;
let browserProfileIdx = 0;
let cachedResolvedVersion = null;
let lastStartOpts = { method: 'saved', phone: null };

function httpsGetText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpsGetText(res.headers.location, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', c => {
        data += c;
        if (data.length > 1024 * 1024) req.destroy();
      });
      res.on('end', () => resolve(data));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('TIMEOUT')));
    req.on('error', reject);
  });
}

async function resolveLiveWaVersion(forceRefresh = false) {
  if (!forceRefresh && cachedResolvedVersion) return cachedResolvedVersion;

  // 1) Caché guardado por diagnostico.js (válido 24h)
  if (!forceRefresh && fs.existsSync(WA_VERSION_CACHE_PATH)) {
    try {
      const saved = JSON.parse(fs.readFileSync(WA_VERSION_CACHE_PATH, 'utf8'));
      if (Array.isArray(saved.version) && saved.version.length === 3 && Date.now() - (saved.verifiedAt || 0) < 24 * 60 * 60 * 1000) {
        cachedResolvedVersion = {
          version: saved.version,
          browser: Array.isArray(saved.browser) ? saved.browser : null,
          source: `cache (${saved.source || 'diagnostico'})`
        };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 2) fetchLatestWaWebVersion() oficial
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const res = await fetchLatestWaWebVersion({});
      if (res?.isLatest && Array.isArray(res.version)) {
        cachedResolvedVersion = { version: res.version, browser: null, source: 'fetchLatestWaWebVersion' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 3) Lectura directa en web.whatsapp.com
  for (const url of ['https://web.whatsapp.com/sw.js', 'https://web.whatsapp.com/']) {
    try {
      const text = await httpsGetText(url, 7000);
      const m = text.match(/"client_revision"\s*:\s*(\d{8,12})/) || text.match(/2\.3000\.(\d{8,12})/);
      if (m) {
        cachedResolvedVersion = { version: [2, 3000, Number(m[1])], browser: null, source: 'web.whatsapp.com' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 4) Registro público wppconnect.io
  try {
    const html = await httpsGetText('https://wppconnect.io/whatsapp-versions/', 7000);
    const nums = [...html.matchAll(/2\.3000\.(\d{8,12})/g)].map(m => Number(m[1]));
    if (nums.length) {
      cachedResolvedVersion = { version: [2, 3000, Math.max(...nums)], browser: null, source: 'wppconnect.io' };
      return cachedResolvedVersion;
    }
  } catch {}

  // 5) fetchLatestBaileysVersion() solo si es la más reciente
  if (typeof fetchLatestBaileysVersion === 'function') {
    try {
      const res = await fetchLatestBaileysVersion();
      if (res?.isLatest && Array.isArray(res.version)) {
        cachedResolvedVersion = { version: res.version, browser: null, source: 'fetchLatestBaileysVersion' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 6) Respaldo actualizado
  cachedResolvedVersion = { version: KNOWN_FALLBACK_VERSION, browser: null, source: 'fallback-nov2026' };
  return cachedResolvedVersion;
}

function destroySocket(sock) {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch {}
  try { sock.ws?.close(); } catch {}
  try { sock.end?.(); } catch {}
}

function extractNumber(jid = '') {
  if (!jid) return '';
  try { jid = jidNormalizedUser(jid); } catch {}
  let number = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  return number.length > 15 ? number.slice(0, 15) : `+${number}`;
}

function getMessageText(msg) {
  const m = msg.message;
  if (!m) return '';
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || '';
}

async function startBot(opts = {}) {
  if (!dbInitialized) {
    await db.init();
    dbInitialized = true;
  }
  messageHandler = require('./handler').messageHandler;

  const useCode = opts.method === 'code';
  const phoneNum = opts.phone ? String(opts.phone).replace(/\D/g, '') : null;
  const forceVersionRefresh = Boolean(opts.forceVersionRefresh);

  lastStartOpts = { method: opts.method || 'saved', phone: phoneNum };

  if (currentSock) {
    destroySocket(currentSock);
    currentSock = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const resolved = await resolveLiveWaVersion(forceVersionRefresh);
  const profile = BROWSER_PROFILES[browserProfileIdx];
  const browserToUse = (!forceVersionRefresh && resolved.browser) ? resolved.browser : profile.value;

  console.log(chalk.gray(`🌐 Conectando con WA Web ${resolved.version.join('.')} (${resolved.source}) | Perfil: ${profile.name}`));

  const sock = makeWASocket({
    version: resolved.version,
    logger,
    browser: browserToUse,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    printQRInTerminal: false,
    emitOwnEvents: true,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 45000
  });

  currentSock = sock;
  let pairingCodeRequested = false;

  sock.ev.on('connection.update', async update => {
    if (sock !== currentSock) return;
    const { connection, qr, lastDisconnect } = update;

    // Pide el código de 8 dígitos apenas WhatsApp acepta el handshake
    if (qr && useCode && phoneNum && !sock.authState.creds?.registered && !pairingCodeRequested) {
      pairingCodeRequested = true;
      try {
        const code = await sock.requestPairingCode(phoneNum);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log(chalk.cyan('\nCódigo de vinculación:'));
        console.log(chalk.bgCyan.black(`   ${formatted}   \n`));
      } catch (e) {
        pairingCodeRequested = false;
        console.log(chalk.red('❌ Error generando código. Verifica el número o usa QR:'), e?.message || e);
      }
      return;
    }

    if (qr && !useCode) {
      console.log(chalk.yellow('\nEscanea el código QR con tu WhatsApp:\n'));
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      restarting = false;
      reconnectAttempts = 0;
      lastStartOpts = { method: 'saved', phone: null };
      console.log(chalk.green('\n✅ BOT CONECTADO EXITOSAMENTE'));
      console.log(chalk.green('📱 Número:'), extractNumber(sock.user?.id || ''));
    }

    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode || 0;
      const reasonText = lastDisconnect?.error?.message || `código ${statusCode}`;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (shouldReconnect && config.autoReconnect) {
        if (restarting) return;
        restarting = true;
        reconnectAttempts++;

        const is405 = statusCode === 405 || /Connection Failure/i.test(reasonText);
        if (is405) {
          cachedResolvedVersion = null;
          browserProfileIdx = (browserProfileIdx + 1) % BROWSER_PROFILES.length;
        }

        destroySocket(sock);
        currentSock = null;

        const baseDelay = Number(config.reconnectDelay) || 4000;
        const delay = Math.min(30000, baseDelay * Math.min(reconnectAttempts, 5));
        console.log(chalk.yellow(`⚠️ Reconectando (${reasonText} [${statusCode}]) en ${(delay / 1000).toFixed(1)}s...`));

        setTimeout(() => {
          restarting = false;
          startBot({ ...lastStartOpts, forceVersionRefresh: is405 });
        }, delay);
      } else {
        destroySocket(sock);
        currentSock = null;
        console.log(chalk.red('❌ Sesión cerrada permanentemente. Borra la carpeta de sesión y vuelve a vincular.'));
      }
    }
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('contacts.upsert', contacts => {
    for (const c of contacts || []) {
      if (!c.id) continue;
      const jid = jidNormalizedUser(c.id);
      store.contacts[jid] = { id: jid, name: c.name || c.notify || '', number: extractNumber(jid) };
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (sock !== currentSock || type !== 'notify') return;

    for (const msg of messages) {
      const msgId = msg.key?.id;
      if (!msgId || processedMessages.has(msgId)) continue;

      processedMessages.add(msgId);
      setTimeout(() => processedMessages.delete(msgId), 60000);

      try {
        if (!msg.message || !msg.key?.remoteJid || msg.key.remoteJid === 'status@broadcast') continue;

        msg.bodyText = getMessageText(msg);

        if (messageHandler) {
          await messageHandler(sock, msg, store);
        }
      } catch (e) {
        console.log(chalk.red('❌ Error procesando mensaje:'), e);
      }
    }
  });

  return sock;
}

module.exports = { startBot };
