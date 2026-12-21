'use strict';

/*
 * Minecraft AFK Bot - repaired edition
 * Target server: 50.117.3.3:9089
 *
 * Required packages:
 * mineflayer, mineflayer-pathfinder, minecraft-data, express
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');

const mineflayer = require('mineflayer');
const { Movements, pathfinder, goals } = require('mineflayer-pathfinder');
const minecraftData = require('minecraft-data');
const express = require('express');

const { GoalBlock } = goals;
const SETTINGS_PATH = path.join(__dirname, 'settings.json');

const DEFAULT_CONFIG = {
  name: 'Minecraft AFK Bot',
  server: {
    ip: '50.117.3.3',
    port: 9089,
    version: '',
    'try-creative': false
  },
  'bot-account': {
    username: process.env.MC_USERNAME || 'AFK_Bot',
    password: process.env.MC_PASSWORD || '',
    type: process.env.MC_AUTH || 'offline'
  },
  utils: {
    'auto-reconnect': true,
    'auto-reconnect-delay': 5000,
    'max-reconnect-delay': 60000,
    'auto-auth': { enabled: false, password: '' },
    'chat-messages': {
      enabled: false,
      messages: [],
      repeat: false,
      'repeat-delay': 60
    },
    'anti-afk': { enabled: false, sneak: false }
  },
  position: { enabled: false, x: 0, y: 64, z: 0 },
  movement: {
    enabled: false,
    'circle-walk': { enabled: false, radius: 3, speed: 5000 },
    'random-jump': { enabled: false, interval: 30000 },
    'look-around': { enabled: false, interval: 10000 }
  },
  modules: { avoidMobs: false, combat: false, beds: false, chat: false },
  combat: { 'attack-mobs': false, 'auto-eat': false },
  beds: { 'place-night': false },
  chat: { respond: false },
  discord: {
    enabled: false,
    webhookUrl: '',
    events: { connect: false, disconnect: false, chat: false }
  }
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(defaults, supplied) {
  const result = { ...defaults };
  if (!isPlainObject(supplied)) return result;

  for (const [key, value] of Object.entries(supplied)) {
    if (isPlainObject(defaults[key])) {
      result[key] = deepMerge(defaults[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function loadConfig() {
  let supplied = {};

  if (fs.existsSync(SETTINGS_PATH)) {
    try {
      supplied = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    } catch (error) {
      throw new Error(`settings.json format error: ${error.message}`);
    }
  } else {
    console.log('[Config] settings.json not found; using defaults.');
  }

  const result = deepMerge(DEFAULT_CONFIG, supplied);

  result.server.ip = process.env.MC_HOST || '50.117.3.3';
  result.server.port = Number(process.env.MC_PORT || 9089);

  if (!Number.isInteger(result.server.port) ||
      result.server.port < 1 ||
      result.server.port > 65535) {
    throw new Error('Invalid Minecraft server port.');
  }

  if (typeof result.server.ip !== 'string' || !result.server.ip.trim()) {
    throw new Error('Invalid Minecraft server IP.');
  }

  if (!result['bot-account'].username ||
      typeof result['bot-account'].username !== 'string') {
    throw new Error('Invalid bot username.');
  }

  if (!Array.isArray(result.utils['chat-messages'].messages)) {
    result.utils['chat-messages'].messages = [];
  }

  return result;
}

const config = loadConfig();
const app = express();
const PORT = Number(process.env.PORT) || 5000;

let bot = null;
let isReconnecting = false;
let reconnectTimeoutId = null;
let connectionTimeoutId = null;

let activeIntervals = new Set();
let activeTimeouts = new Set();

let lastDiscordSend = 0;
let discordQueue = Promise.resolve();

const DISCORD_RATE_LIMIT_MS = 5000;
const MAX_STORED_ERRORS = 50;

const botState = {
  connected: false,
  lastActivity: Date.now(),
  reconnectAttempts: 0,
  startTime: Date.now(),
  connectedAt: null,
  errors: [],
  wasThrottled: false,
  lastDisconnectReason: null
};

function logError(type, message) {
  botState.errors.push({
    type,
    message: String(message).slice(0, 500),
    time: Date.now()
  });

  if (botState.errors.length > MAX_STORED_ERRORS) {
    botState.errors.shift();
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function addInterval(callback, delay) {
  const safeDelay = Math.max(250, Number(delay) || 1000);

  const id = setInterval(() => {
    try {
      callback();
    } catch (error) {
      console.error('[Timer] Interval error:', error.message);
      logError('interval', error.message);
    }
  }, safeDelay);

  activeIntervals.add(id);
  return id;
}

function addTimeout(callback, delay) {
  const safeDelay = Math.max(0, Number(delay) || 0);

  const id = setTimeout(() => {
    activeTimeouts.delete(id);

    try {
      callback();
    } catch (error) {
      console.error('[Timer] Timeout error:', error.message);
      logError('timeout', error.message);
    }
  }, safeDelay);

  activeTimeouts.add(id);
  return id;
}

function clearAllTimers() {
  for (const id of activeIntervals) clearInterval(id);
  for (const id of activeTimeouts) clearTimeout(id);

  activeIntervals.clear();
  activeTimeouts.clear();
}

function clearConnectionTimers() {
  if (connectionTimeoutId) {
    clearTimeout(connectionTimeoutId);
  }

  connectionTimeoutId = null;

  if (reconnectTimeoutId) {
    clearTimeout(reconnectTimeoutId);
  }

  reconnectTimeoutId = null;
}

function stopBotControls(targetBot) {
  if (!targetBot ||
      typeof targetBot.setControlState !== 'function') return;

  for (const control of [
    'forward',
    'back',
    'left',
    'right',
    'jump',
    'sneak',
    'sprint'
  ]) {
    try {
      targetBot.setControlState(control, false);
    } catch {
      // Bot may already be disconnected.
    }
  }
}

function formatUptime(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;

  return `${hours}h ${minutes}m ${remaining}s`;
}

// -------------------------- DASHBOARD --------------------------

app.get('/', (_req, res) => {
  const title = escapeHtml(config.name);
  const address = escapeHtml(
    `${config.server.ip}:${config.server.port}`
  );

  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} Dashboard</title>

<style>
*{box-sizing:border-box}
body{
margin:0;
min-height:100vh;
display:grid;
place-items:center;
padding:24px;
background:#0f172a;
color:#f8fafc;
font-family:Inter,system-ui,sans-serif
}
main{
width:min(100%,460px);
padding:30px;
background:#111827;
border:1px solid #263449;
border-radius:22px;
box-shadow:0 20px 60px #0006
}
h1{text-align:center;font-size:26px;margin:0 0 25px}
.card{
padding:18px;
margin:12px 0;
background:#1f2937;
border-left:4px solid #2dd4bf;
border-radius:12px
}
.label{
font-size:12px;
color:#94a3b8;
text-transform:uppercase;
letter-spacing:1px;
margin-bottom:8px
}
.value{
font-size:19px;
font-weight:700;
color:#5eead4;
overflow-wrap:anywhere
}
.dot{
display:inline-block;
width:10px;
height:10px;
border-radius:50%;
background:#f87171;
margin-right:8px
}
.online{background:#4ade80}
a{
display:block;
text-align:center;
padding:14px;
margin-top:20px;
border-radius:12px;
background:#2dd4bf;
color:#0f172a;
font-weight:700;
text-decoration:none
}
.muted{
text-align:center;
color:#64748b;
font-size:12px;
margin-top:18px
}
</style>
</head>

<body>
<main>
<h1>🤖 ${title}</h1>

<section class="card">
<div class="label">Bot status</div>
<div class="value">
<span id="dot" class="dot"></span>
<span id="status">Connecting...</span>
</div>
</section>

<section class="card">
<div class="label">Process uptime</div>
<div class="value" id="uptime">0s</div>
</section>

<section class="card">
<div class="label">Coordinates</div>
<div class="value" id="coords">Not available</div>
</section>

<section class="card">
<div class="label">Minecraft server</div>
<div class="value">${address}</div>
</section>

<a href="/tutorial">Setup guide</a>
<div class="muted">Status refreshes every 5 seconds</div>
</main>

<script>
async function refresh(){
  const status=document.getElementById('status');
  const dot=document.getElementById('dot');

  try{
    const response=await fetch('/health',{cache:'no-store'});

    if(!response.ok) throw new Error('HTTP '+response.status);

    const data=await response.json();
    const online=data.status==='connected';

    status.textContent=online?'Online':'Disconnected / reconnecting';
    dot.className=online?'dot online':'dot';

    document.getElementById('uptime').textContent=data.uptimeText;

    document.getElementById('coords').textContent=data.coords
      ? Math.floor(data.coords.x)+', '+
        Math.floor(data.coords.y)+', '+
        Math.floor(data.coords.z)
      : 'Not available';

  }catch(error){
    status.textContent='Dashboard error';
    dot.className='dot';
  }
}

refresh();
setInterval(refresh,5000);
</script>
</body>
</html>`);
});

app.get('/tutorial', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Setup guide</title>
<style>
body{
max-width:800px;
margin:35px auto;
padding:0 20px;
background:#0f172a;
color:#cbd5e1;
font:16px/1.6 system-ui
}
h1,h2{color:#2dd4bf}
.card{
background:#1e293b;
padding:20px;
border-radius:12px;
margin:16px 0
}
code{
background:#334155;
padding:3px 6px;
border-radius:5px
}
a{color:#38bdf8}
</style>
</head>
<body>

<a href="/">← Dashboard</a>

<h1>Bot setup guide</h1>

<div class="card">
<h2>Server</h2>
<p>This bot is configured for
<code>${escapeHtml(config.server.ip)}:${config.server.port}</code>.
</p>
<p>To change the Minecraft account, edit
<code>bot-account</code> in <code>settings.json</code>.
</p>
</div>

<div class="card">
<h2>Start</h2>
<p>Install dependencies with <code>npm install</code>,
then start using <code>npm start</code> or
<code>node index.js</code>.</p>
</div>

</body>
</html>`);
});

app.get('/health', (_req, res) => {
  const position = bot && bot.entity && bot.entity.position;
  const uptime = Math.floor(
    (Date.now() - botState.startTime) / 1000
  );

  res.json({
    status: botState.connected ? 'connected' : 'disconnected',
    uptime,
    uptimeText: formatUptime(uptime),
    coords: position
      ? { x: position.x, y: position.y, z: position.z }
      : null,
    server: `${config.server.ip}:${config.server.port}`,
    lastActivity: botState.lastActivity,
    reconnectAttempts: botState.reconnectAttempts,
    lastDisconnectReason: botState.lastDisconnectReason,
    memoryMB: Math.round(
      process.memoryUsage().heapUsed / 1024 / 1024
    )
  });
});

app.get('/ping', (_req, res) => {
  res.status(200).send('pong');
});

const webServer = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[HTTP] Dashboard started on port ${PORT}`);
});

webServer.on('error', error => {
  console.error(`[HTTP] Server error: ${error.message}`);
  logError('http', error.message);

  if (error.code === 'EADDRINUSE') {
    console.error('[HTTP] PORT is already in use.');
  }
});

// -------------------------- SELF PING --------------------------

let selfPingInterval = null;

function startSelfPing() {
  const externalUrl = process.env.RENDER_EXTERNAL_URL;

  if (!externalUrl) return;

  let parsed;

  try {
    parsed = new URL(externalUrl);
  } catch {
    console.warn('[KeepAlive] Invalid RENDER_EXTERNAL_URL.');
    return;
  }

  selfPingInterval = setInterval(() => {
    const client = parsed.protocol === 'https:' ? https : http;

    const request = client.get(
      new URL('/ping', parsed),
      response => response.resume()
    );

    request.setTimeout(
      10000,
      () => request.destroy(new Error('Self-ping timeout'))
    );

    request.on('error', error => {
      console.warn('[KeepAlive] Ping failed:', error.message);
    });

  }, 10 * 60 * 1000);

  console.log('[KeepAlive] Optional self-ping enabled.');
}

startSelfPing();

// -------------------------- DISCORD --------------------------

function sendDiscordWebhook(content, color = 0x0099ff) {
  const discord = config.discord;

  if (
    !discord.enabled ||
    !discord.webhookUrl ||
    discord.webhookUrl.includes('YOUR_DISCORD')
  ) return;

  let webhook;

  try {
    webhook = new URL(discord.webhookUrl);

    if (webhook.protocol !== 'https:') {
      throw new Error('Webhook URL must use HTTPS.');
    }
  } catch (error) {
    console.warn('[Discord] Invalid webhook URL:', error.message);
    return;
  }

  const payload = JSON.stringify({
    username: config.name,
    embeds: [{
      description: String(content).slice(0, 4000),
      color,
      timestamp: new Date().toISOString(),
      footer: { text: 'Minecraft AFK Bot' }
    }]
  });

  discordQueue = discordQueue.then(async () => {
    const wait = Math.max(
      0,
      lastDiscordSend + DISCORD_RATE_LIMIT_MS - Date.now()
    );

    if (wait) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }

    lastDiscordSend = Date.now();

    await new Promise(resolve => {
      const request = https.request({
        hostname: webhook.hostname,
        port: webhook.port || 443,
        path: webhook.pathname + webhook.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, response => {
        response.resume();

        if (
          response.statusCode < 200 ||
          response.statusCode >= 300
        ) {
          console.warn(`[Discord] Webhook HTTP ${response.statusCode}`);
        }

        resolve();
      });

      request.setTimeout(
        10000,
        () => request.destroy(new Error('Webhook timeout'))
      );

      request.on('error', error => {
        console.warn('[Discord] Send failed:', error.message);
        resolve();
      });

      request.end(payload);
    });
  }).catch(error => {
    console.warn('[Discord] Queue error:', error.message);
  });
}

// -------------------------- RECONNECT --------------------------

function getReconnectDelay() {
  if (botState.wasThrottled) {
    botState.wasThrottled = false;

    return 60000 + Math.floor(Math.random() * 30000);
  }

  const base = Math.max(
    1000,
    Number(config.utils['auto-reconnect-delay']) || 5000
  );

  const maximum = Math.max(
    base,
    Number(config.utils['max-reconnect-delay']) || 60000
  );

  const exponent = Math.min(botState.reconnectAttempts, 8);

  return Math.min(base * (2 ** exponent), maximum) +
    Math.floor(Math.random() * 1500);
}

function scheduleReconnect(force = false) {
  if (!force && !config.utils['auto-reconnect']) return;
  if (reconnectTimeoutId) return;

  botState.connected = false;
  botState.connectedAt = null;

  isReconnecting = true;
  botState.reconnectAttempts += 1;

  const delay = getReconnectDelay();

  console.log(
    `[Bot] Reconnecting in ${Math.ceil(delay / 1000)}s ` +
    `(attempt ${botState.reconnectAttempts})`
  );

  reconnectTimeoutId = setTimeout(() => {
    reconnectTimeoutId = null;
    isReconnecting = false;

    createBot();
  }, delay);
}

function cleanupBot(targetBot) {
  clearAllTimers();
  stopBotControls(targetBot);

  if (targetBot) {
    try {
      targetBot.removeAllListeners();
    } catch {}

    try {
      targetBot.end();
    } catch {}
  }
}

function safeChat(targetBot, message) {
  if (
    !targetBot ||
    !botState.connected ||
    typeof message !== 'string' ||
    !message.trim()
  ) return;

  try {
    targetBot.chat(message.slice(0, 256));
    botState.lastActivity = Date.now();
  } catch (error) {
    console.warn('[Chat] Send failed:', error.message);
  }
}

// -------------------------- BOT CREATION --------------------------

function createBot() {
  if (bot && botState.connected) {
    console.log('[Bot] Already connected; duplicate creation prevented.');
    return;
  }

  if (isReconnecting && reconnectTimeoutId) return;

  if (bot) {
    const previousBot = bot;
    bot = null;
    cleanupBot(previousBot);
  } else {
    clearAllTimers();
  }

  clearConnectionTimers();

  console.log(
    `[Bot] Connecting to ${config.server.ip}:${config.server.port}...`
  );

  const account = config['bot-account'];

  const requestedVersion =
    typeof config.server.version === 'string' &&
    config.server.version.trim()
      ? config.server.version.trim()
      : false;

  let currentBot;

  try {
    currentBot = mineflayer.createBot({
      username: account.username,
      password: account.password || undefined,
      auth: account.type || 'offline',
      host: config.server.ip,
      port: config.server.port,
      version: requestedVersion,
      hideErrors: false,
      checkTimeoutInterval: 30000,
      connectTimeout: 30000
    });

    bot = currentBot;
    currentBot.loadPlugin(pathfinder);

  } catch (error) {
    console.error('[Bot] Could not create bot:', error.message);
    logError('create', error.message);
    scheduleReconnect();
    return;
  }

  let spawnHandled = false;
  let disconnectNotified = false;

  connectionTimeoutId = setTimeout(() => {
    if (bot !== currentBot || botState.connected) return;

    console.warn('[Bot] Connection timed out before spawn.');

    logError(
      'connection-timeout',
      'Spawn was not received within 120 seconds'
    );

    bot = null;

    try {
      currentBot.end();
    } catch {}

    scheduleReconnect();

  }, 120000);

  currentBot.once('spawn', () => {
    if (bot !== currentBot || spawnHandled) return;

    spawnHandled = true;

    if (connectionTimeoutId) {
      clearTimeout(connectionTimeoutId);
    }

    connectionTimeoutId = null;

    botState.connected = true;
    botState.connectedAt = Date.now();
    botState.lastActivity = Date.now();
    botState.reconnectAttempts = 0;
    botState.lastDisconnectReason = null;

    isReconnecting = false;

    console.log(
      `[Bot] Connected and spawned. Minecraft version: ` +
      `${currentBot.version || 'unknown'}`
    );

    if (config.discord.events.connect) {
      sendDiscordWebhook(
        `[+] Connected to \`${config.server.ip}:${config.server.port}\``,
        0x4ade80
      );
    }

    try {
      const mcData = minecraftData(currentBot.version);

      if (!mcData) {
        throw new Error(
          `minecraft-data does not support ${currentBot.version}`
        );
      }

      const defaultMove = new Movements(currentBot, mcData);

      defaultMove.allowFreeMotion = false;
      defaultMove.canDig = false;
      defaultMove.liquidCost = 1000;
      defaultMove.fallDamageCost = 1000;
      defaultMove.allowParkour = false;

      initializeModules(currentBot, mcData, defaultMove);

    } catch (error) {
      console.error('[Bot] Module initialization failed:', error.message);
      logError('module-init', error.message);
    }

    if (config.server['try-creative']) {
      addTimeout(() => {
        if (bot === currentBot && botState.connected) {
          safeChat(currentBot, '/gamemode creative');
        }
      }, 3000);
    }

    currentBot.on('messagestr', message => {
      if (bot !== currentBot) return;

      if (String(message).toLowerCase().includes('creative mode')) {
        console.log('[Bot] Creative mode confirmation received.');
      }
    });
  });

  currentBot.on('kicked', reason => {
    if (bot !== currentBot) return;

    const text = typeof reason === 'string'
      ? reason
      : JSON.stringify(reason);

    console.warn('[Bot] Kicked:', text);

    botState.lastDisconnectReason = `Kicked: ${text}`;
    logError('kicked', text);

    const normalized = text.toLowerCase();

    if (
      normalized.includes('throttl') ||
      normalized.includes('wait before reconnect') ||
      normalized.includes('too fast')
    ) {
      botState.wasThrottled = true;
    }
  });

  currentBot.on('end', reason => {
    if (bot !== currentBot) return;

    const text = String(reason || 'Unknown reason');

    console.warn('[Bot] Disconnected:', text);

    botState.connected = false;
    botState.connectedAt = null;
    botState.lastDisconnectReason = text;

    clearAllTimers();
    stopBotControls(currentBot);

    if (
      !disconnectNotified &&
      config.discord.events.disconnect
    ) {
      disconnectNotified = true;

      sendDiscordWebhook(
        `[-] Disconnected: ${text}`,
        0xf87171
      );
    }

    scheduleReconnect();
  });

  currentBot.on('error', error => {
    if (bot !== currentBot) return;

    const message = error && error.message
      ? error.message
      : String(error);

    console.error('[Bot] Error:', message);
    logError('bot-error', message);
  });
}

// -------------------------- MODULES --------------------------

function initializeModules(targetBot, mcData, defaultMove) {
  console.log('[Modules] Initializing...');

  const utils = config.utils;
  const movement = config.movement;

  // Auto-auth responds only to recognizable prompts.
  if (
    utils['auto-auth'].enabled &&
    utils['auto-auth'].password
  ) {
    let authHandled = false;

    targetBot.on('messagestr', message => {
      if (
        bot !== targetBot ||
        authHandled ||
        !botState.connected
      ) return;

      const lower = String(message).toLowerCase();

      if (
        /(\/register|register\s+|please register|ro‘yxatdan o‘ting)/i.test(lower)
      ) {
        authHandled = true;

        safeChat(
          targetBot,
          `/register ${utils['auto-auth'].password} ${utils['auto-auth'].password}`
        );

        console.log('[Auth] Register prompt detected.');

      } else if (
        /(\/login|login\s+|please login|log in|tizimga kiring)/i.test(lower)
      ) {
        authHandled = true;

        safeChat(
          targetBot,
          `/login ${utils['auto-auth'].password}`
        );

        console.log('[Auth] Login prompt detected.');
      }
    });
  }

  const chatConfig = utils['chat-messages'];

  const messages = chatConfig.messages.filter(
    message => typeof message === 'string' && message.trim()
  );

  if (chatConfig.enabled && messages.length > 0) {
    if (chatConfig.repeat) {
      let index = 0;

      const repeatSeconds = Math.max(
        10,
        Number(chatConfig['repeat-delay']) || 60
      );

      addInterval(() => {
        if (bot !== targetBot || !botState.connected) return;

        safeChat(targetBot, messages[index]);

        index = (index + 1) % messages.length;

      }, repeatSeconds * 1000);

    } else {
      messages.forEach((message, index) => {
        addTimeout(() => {
          if (bot === targetBot && botState.connected) {
            safeChat(targetBot, message);
          }
        }, index * 1500);
      });
    }
  }

  if (
    config.position.enabled &&
    !movement['circle-walk'].enabled
  ) {
    try {
      targetBot.pathfinder.setMovements(defaultMove);

      targetBot.pathfinder.setGoal(
        new GoalBlock(
          Math.floor(Number(config.position.x) || 0),
          Math.floor(Number(config.position.y) || 64),
          Math.floor(Number(config.position.z) || 0)
        )
      );

      console.log('[Position] Moving to configured coordinates.');

    } catch (error) {
      console.warn('[Position] Could not set goal:', error.message);
    }
  }

  if (utils['anti-afk'].enabled) {
    addInterval(() => {
      if (bot !== targetBot || !botState.connected) return;

      try {
        targetBot.swingArm();
      } catch {}
    }, 30000);

    addInterval(() => {
      if (bot !== targetBot || !botState.connected) return;

      try {
        targetBot.setQuickBarSlot(Math.floor(Math.random() * 9));
        botState.lastActivity = Date.now();
      } catch {}
    }, 90000);

    if (utils['anti-afk'].sneak) {
      try {
        targetBot.setControlState('sneak', true);
      } catch {}
    }
  }

  if (movement.enabled !== false) {
    if (movement['circle-walk'].enabled) {
      startCircleWalk(targetBot, defaultMove);
    }

    if (
      movement['random-jump'].enabled &&
      !movement['circle-walk'].enabled
    ) {
      startRandomJump(targetBot);
    }

    if (movement['look-around'].enabled) {
      startLookAround(targetBot);
    }
  }

  if (config.modules.avoidMobs && !config.modules.combat) {
    avoidMobs(targetBot);
  }

  if (config.modules.combat) {
    combatModule(targetBot, mcData);
  }

  if (config.modules.beds) {
    bedModule(targetBot);
  }

  if (config.modules.chat) {
    chatModule(targetBot);
  }

  console.log('[Modules] Initialization complete.');
}

// -------------------------- MOVEMENT --------------------------

function startCircleWalk(targetBot, defaultMove) {
  const radius = Math.max(
    1,
    Number(config.movement['circle-walk'].radius) || 3
  );

  const interval = Math.max(
    2000,
    Number(config.movement['circle-walk'].speed) || 5000
  );

  let angle = 0;

  addInterval(() => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      !targetBot.entity
    ) return;

    try {
      const position = targetBot.entity.position;

      const x = Math.floor(
        position.x + Math.cos(angle) * radius
      );

      const z = Math.floor(
        position.z + Math.sin(angle) * radius
      );

      targetBot.pathfinder.setMovements(defaultMove);

      targetBot.pathfinder.setGoal(
        new GoalBlock(x, Math.floor(position.y), z)
      );

      angle = (angle + Math.PI / 4) % (Math.PI * 2);

      botState.lastActivity = Date.now();

    } catch (error) {
      console.warn('[CircleWalk] Error:', error.message);
    }

  }, interval);
}

function startRandomJump(targetBot) {
  const interval = Math.max(
    5000,
    Number(config.movement['random-jump'].interval) || 30000
  );

  addInterval(() => {
    if (bot !== targetBot || !botState.connected) return;

    try {
      targetBot.setControlState('jump', true);

      addTimeout(() => {
        if (bot === targetBot) {
          targetBot.setControlState('jump', false);
        }
      }, 250);

    } catch (error) {
      console.warn('[RandomJump] Error:', error.message);
    }

  }, interval);
}

function startLookAround(targetBot) {
  const interval = Math.max(
    3000,
    Number(config.movement['look-around'].interval) || 10000
  );

  addInterval(() => {
    if (bot !== targetBot || !botState.connected) return;

    try {
      targetBot.look(
        Math.random() * Math.PI * 2 - Math.PI,
        Math.random() * Math.PI / 3 - Math.PI / 6,
        false
      );

      botState.lastActivity = Date.now();

    } catch (error) {
      console.warn('[LookAround] Error:', error.message);
    }

  }, interval);
}

// -------------------------- OTHER MODULES --------------------------

function avoidMobs(targetBot) {
  addInterval(() => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      !targetBot.entity
    ) return;

    try {
      const nearbyMobs = Object.values(targetBot.entities).filter(
        entity =>
          entity.type === 'mob' &&
          entity.position &&
          targetBot.entity.position.distanceTo(entity.position) < 5
      );

      if (nearbyMobs.length) {
        targetBot.setControlState('back', true);

        addTimeout(() => {
          if (bot === targetBot) {
            targetBot.setControlState('back', false);
          }
        }, 500);
      }

    } catch (error) {
      console.warn('[AvoidMobs] Error:', error.message);
    }

  }, 2000);
}

function combatModule(targetBot, mcData) {
  let lastAttackTime = 0;
  let isEating = false;

  targetBot.on('physicsTick', () => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      !config.combat['attack-mobs'] ||
      !targetBot.entity
    ) return;

    const now = Date.now();

    if (now - lastAttackTime < 700) return;

    try {
      const nearestMob = Object.values(targetBot.entities)
        .filter(entity => entity.type === 'mob' && entity.position)
        .map(entity => ({
          entity,
          distance: targetBot.entity.position.distanceTo(entity.position)
        }))
        .filter(item => item.distance < 4)
        .sort((a, b) => a.distance - b.distance)[0];

      if (nearestMob) {
        targetBot.attack(nearestMob.entity);
        lastAttackTime = now;
      }

    } catch (error) {
      console.warn('[Combat] Attack error:', error.message);
    }
  });

  targetBot.on('health', async () => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      !config.combat['auto-eat'] ||
      isEating
    ) return;

    if (targetBot.food >= 14) return;

    const food = targetBot.inventory.items().find(item => {
      const foodInfo =
        mcData.foodsByName && mcData.foodsByName[item.name];

      return Boolean(foodInfo || item.foodPoints > 0);
    });

    if (!food) return;

    isEating = true;

    try {
      await targetBot.equip(food, 'hand');

      if (bot === targetBot && botState.connected) {
        await targetBot.consume();
      }

    } catch (error) {
      console.warn('[AutoEat] Error:', error.message);

    } finally {
      isEating = false;
    }
  });
}

function bedModule(targetBot) {
  let sleepAttemptRunning = false;

  addInterval(async () => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      !config.beds['place-night'] ||
      sleepAttemptRunning
    ) return;

    if (
      !targetBot.time ||
      typeof targetBot.time.timeOfDay !== 'number'
    ) return;

    const timeOfDay = targetBot.time.timeOfDay;
    const isNight = timeOfDay >= 12500 && timeOfDay <= 23500;

    if (!isNight) return;

    sleepAttemptRunning = true;

    try {
      const bed = targetBot.findBlock({
        matching: block =>
          block && block.name && block.name.includes('bed'),
        maxDistance: 8
      });

      if (bed) {
        await targetBot.sleep(bed);
      }

    } catch (error) {
      if (
        error &&
        !/not possible|too far|monsters/i.test(error.message || '')
      ) {
        console.warn('[Bed] Sleep error:', error.message);
      }

    } finally {
      sleepAttemptRunning = false;
    }

  }, 10000);
}

function chatModule(targetBot) {
  targetBot.on('chat', (username, message) => {
    if (
      bot !== targetBot ||
      !botState.connected ||
      username === targetBot.username
    ) return;

    try {
      if (config.discord.events.chat) {
        sendDiscordWebhook(
          `💬 **${username}**: ${String(message).slice(0, 1000)}`,
          0x7289da
        );
      }

      if (config.chat.respond) {
        const normalized = String(message).toLowerCase();

        if (/\b(hello|hi|salom)\b/i.test(normalized)) {
          safeChat(targetBot, `Hello, ${username}!`);
        }
      }

    } catch (error) {
      console.warn('[Chat] Handler error:', error.message);
    }
  });
}

// -------------------------- CONSOLE COMMANDS --------------------------

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: Boolean(process.stdin.isTTY)
});

rl.on('line', line => {
  const command = String(line).trim();

  if (!command) return;

  if (command === 'status') {
    console.log(
      `[Status] Connected: ${botState.connected}; ` +
      `Uptime: ${formatUptime(
        (Date.now() - botState.startTime) / 1000
      )}; Reconnects: ${botState.reconnectAttempts}`
    );

    return;
  }

  if (command === 'reconnect') {
    console.log('[Console] Manual reconnect requested.');

    clearConnectionTimers();
    isReconnecting = false;

    const current = bot;
    bot = null;

    botState.connected = false;

    if (current) cleanupBot(current);

    scheduleReconnect(true);

    return;
  }

  if (!bot || !botState.connected) {
    console.log(
      '[Console] Bot is not connected. Available commands: status, reconnect'
    );

    return;
  }

  if (command.startsWith('say ')) {
    safeChat(bot, command.slice(4));

  } else if (command.startsWith('cmd ')) {
    safeChat(bot, `/${command.slice(4)}`);

  } else {
    safeChat(bot, command);
  }
});

// -------------------------- SHUTDOWN --------------------------

let shuttingDown = false;

function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;

  shuttingDown = true;
  process.exitCode = exitCode;

  console.log(`[System] ${signal} received; shutting down.`);

  clearConnectionTimers();
  clearAllTimers();

  if (selfPingInterval) {
    clearInterval(selfPingInterval);
  }

  const current = bot;

  bot = null;
  botState.connected = false;

  if (current) {
    stopBotControls(current);

    try {
      current.end();
    } catch {}
  }

  rl.close();

  webServer.close(() => {
    process.exit(process.exitCode || 0);
  });

  setTimeout(() => {
    process.exit(process.exitCode || 0);
  }, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', error => {
  console.error(
    '[FATAL] Uncaught exception:',
    error && error.stack ? error.stack : error
  );

  logError(
    'uncaught-exception',
    error && error.message ? error.message : error
  );

  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', reason => {
  const message = reason && reason.stack
    ? reason.stack
    : String(reason);

  console.error('[Promise] Unhandled rejection:', message);

  logError('unhandled-rejection', message);
});

// -------------------------- START --------------------------

console.log('='.repeat(54));

console.log(` ${config.name} - Repaired Edition`);
console.log(` Minecraft server: ${config.server.ip}:${config.server.port}`);

console.log(
  ` Account: ${config['bot-account'].username} ` +
  `(${config['bot-account'].type || 'offline'})`
);

console.log(
  ` Auto reconnect: ${
    config.utils['auto-reconnect'] ? 'enabled' : 'disabled'
  }`
);

console.log('='.repeat(54));

createBot();
