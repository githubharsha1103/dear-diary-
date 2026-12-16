require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const qrcode = require('qrcode');
const cron = require('node-cron');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { GoogleGenAI } = require('@google/genai');

const apiKey = (process.env.GEMINI_API_KEY || process.env.DEFAULT_GEMINI_API_KEY || '').trim();
let ai = null;
if (apiKey) {
  try { ai = new GoogleGenAI({ apiKey }); }
  catch (error) { console.error('Could not initialize Gemini. The web dashboard will remain available:', error.message); }
} else console.error('Gemini is not configured. The web dashboard will run, but diary generation is unavailable until an API key is set.');

function isWhatsAppAuthLockError(error, depth = 0) {
  if (!error || depth > 4) return false;
  const code = error.code || error.errno;
  const context = `${error.message || ''} ${error.path || ''} ${error.stack || ''}`;
  if ((code === 'EBUSY' || code === 'EPERM') && /unlink/i.test(context) && /LocalAuth\.js|\.wwebjs_auth/i.test(context)) return true;
  if (Array.isArray(error.errors) && error.errors.some((nested) => isWhatsAppAuthLockError(nested, depth + 1))) return true;
  return error.cause ? isWhatsAppAuthLockError(error.cause, depth + 1) : false;
}

function isPuppeteerShutdownError(error, depth = 0) {
  if (!error || depth > 4) return false;
  const context = `${error.message || ''} ${error.stack || ''}`;
  if (/Attempted to use detached Frame|Target closed|Session closed/i.test(context)) return true;
  if (Array.isArray(error.errors) && error.errors.some((nested) => isPuppeteerShutdownError(nested, depth + 1))) return true;
  return error.cause ? isPuppeteerShutdownError(error.cause, depth + 1) : false;
}

function logProcessError(kind, error) {
  const date = new Date().toISOString();
  const stack = error?.stack || (error instanceof Error ? error.message : String(error));
  if (isWhatsAppAuthLockError(error)) {
    console.warn(`[${date}] ${kind}: recoverable WhatsApp auth file lock\n${stack}`);
    return;
  }
  if (isPuppeteerShutdownError(error)) {
    console.warn(`[${date}] ${kind}: recoverable Puppeteer shutdown error\n${stack}`);
    return;
  }
  console.error(`[${date}] ${kind}\n${stack}`);
}
process.on('unhandledRejection', (reason) => {
  logProcessError('Unhandled promise rejection', reason);
});
process.on('uncaughtException', (error) => logProcessError('Uncaught exception', error));

const requestedPort = Number.parseInt(process.env.PORT || '3000', 10);
const PORT = Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65535 ? requestedPort : 3000;
const requestedMaxUsers = Number.parseInt(process.env.MAX_USERS || '10', 10);
const MAX_USERS = Number.isInteger(requestedMaxUsers) && requestedMaxUsers >= 1 ? requestedMaxUsers : 10;
const TIMEZONE = process.env.TIMEZONE || 'Asia/Kolkata';
const USERS_FILE = path.join(__dirname, 'users.json');
const DEFAULT_AUTH_DIRECTORY = process.platform === 'linux'
  ? path.join(__dirname, '.wwebjs_auth')
  : path.join(os.tmpdir(), 'whatsapp-diary-auth');
const AUTH_DIRECTORY = process.env.WWEBJS_AUTH_DIR || DEFAULT_AUTH_DIRECTORY;
const DATA_DIRECTORY = path.join(__dirname, 'data');
function loadOrCreateSessionSecret() {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured) return configured;
  const secret = crypto.randomBytes(48).toString('hex');
  const envFile = path.join(__dirname, '.env');
  try {
    let contents = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    if (/^[ \t]*SESSION_SECRET[ \t]*=/m.test(contents)) contents = contents.replace(/^[ \t]*SESSION_SECRET[ \t]*=.*$/m, `SESSION_SECRET=${secret}`);
    else contents = `${contents}${contents && !contents.endsWith('\n') ? '\n' : ''}SESSION_SECRET=${secret}\n`;
    const tempFile = `${envFile}.tmp`;
    fs.writeFileSync(tempFile, contents, { encoding: 'utf8', mode: 0o600 });
    const fd = fs.openSync(tempFile, 'r+'); fs.fsyncSync(fd); fs.closeSync(fd);
    fs.renameSync(tempFile, envFile);
    process.env.SESSION_SECRET = secret;
    console.log('Generated and saved SESSION_SECRET in .env.');
    return secret;
  } catch (error) {
    console.error('Could not persist SESSION_SECRET in .env; using a stable key derived from the configured Gemini key:', error.message);
    return crypto.createHash('sha256').update(`${apiKey}:whatsapp-diary-session`).digest('hex');
  }
}
const SESSION_SECRET = loadOrCreateSessionSecret();
function getWhatsAppClientId(username) { return String(username || '').trim().replace(/[^A-Za-z0-9_-]/g, '_'); }
function getWhatsAppSessionDirectory(session) { return path.join(AUTH_DIRECTORY, `session-${session.clientId}`); }
const BROWSER_EXECUTABLE_PATH = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean).find((executablePath) => fs.existsSync(executablePath));
const PUPPETEER_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
  '--no-first-run', '--no-zygote', '--disable-extensions', '--disable-background-networking',
];
const CHROMIUM_SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
function removeStaleChromiumSingletonFiles(sessionDirectory) {
  for (const filename of CHROMIUM_SINGLETON_FILES) {
    fs.rmSync(path.join(sessionDirectory, filename), { force: true, maxRetries: 3, retryDelay: 100 });
  }
}
if (PORT !== requestedPort) console.error('Invalid PORT; using 3000.');
if (MAX_USERS !== requestedMaxUsers) console.error('Invalid MAX_USERS; using 10.');

function getDateStringInTimezone(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function getTodayDateString() { return getDateStringInTimezone(new Date()); }
function getTimeStringInTimezone(date) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}
function getCurrentTimeString() { return getTimeStringInTimezone(new Date()); }
function isValidUsername(value) {
  return typeof value === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?$/.test(value);
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { passwordHash: `${salt}:${hash}` };
}
function verifyPassword(password, passwordHash) {
  if (typeof passwordHash !== 'string') return false;
  const [salt, hashHex] = passwordHash.split(':');
  if (!salt || !/^[a-f\d]{128}$/i.test(hashHex || '')) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function signSession(username, expiresAt) {
  const payload = Buffer.from(JSON.stringify({ username, expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function verifySession(value) {
  if (typeof value !== 'string') return null;
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!isValidUsername(data.username) || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) return null;
    return data.username;
  } catch { return null; }
}
function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    try { cookies[name] = decodeURIComponent(part.slice(separator + 1).trim()); } catch { /* malformed cookie */ }
  }
  return cookies;
}
function normalizePhone(value) { return String(value || '').replace(/\D/g, ''); }
function safeContactId(value) { return typeof value === 'string' && /^[a-f\d]{24}$/i.test(value); }
function userDataDirectory(username) {
  if (!isValidUsername(username) || path.basename(username) !== username) throw new Error('Invalid account identifier.');
  return path.join(DATA_DIRECTORY, username);
}
function contactPaths(username, contactId) {
  if (!isValidUsername(username) || path.basename(username) !== username || !safeContactId(contactId) || path.basename(contactId) !== contactId) {
    throw new Error('Invalid account or contact identifier.');
  }
  const root = userDataDirectory(username);
  return { logs: path.join(root, 'logs', contactId), diaries: path.join(root, 'diaries', contactId) };
}
function writeJsonAtomic(filePath, data) {
  const tempFile = `${filePath}.tmp`;
  let descriptor;
  try {
    fs.writeFileSync(tempFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    descriptor = fs.openSync(tempFile, 'r+');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(tempFile, filePath);
  } catch (error) {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch { /* best effort */ } }
    try { fs.rmSync(tempFile, { force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* best effort */ }
    throw error;
  }
}
function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}
function whatsappCall(label, operation, timeoutMs = 30000) {
  return withTimeout(Promise.resolve().then(operation), timeoutMs, label);
}
async function destroyWhatsAppClient(client, label) {
  try {
    await whatsappCall(label, () => client.destroy(), 10000);
    return true;
  } catch (error) {
    logProcessError(label, error);
    try { client.pupBrowser?.process?.()?.kill(); } catch (killError) { logProcessError(`${label} browser kill`, killError); }
    return false;
  }
}
function safeEventCallback(label, callback) {
  return (...args) => withTimeout(Promise.resolve().then(() => callback(...args)), 120000, `WhatsApp ${label} callback`).catch((error) => {
    logProcessError(`WhatsApp ${label} event`, error);
  });
}
function relationshipGuidance(relationship) {
  const guidance = {
    Partner: 'Write with gentle affection and appreciation, grounded in the actual conversation.',
    Friend: 'Use a warm, relaxed tone that reflects trust, shared humor, and care.',
    Parent: 'Use a respectful, loving tone that reflects care, gratitude, and family connection.',
    Sibling: 'Use a familiar, affectionate tone that reflects the natural closeness of siblings.',
    Mentor: 'Use a thoughtful, respectful tone focused on ideas, support, learning, and collaboration.',
  };
  return guidance[relationship] || guidance.Friend;
}

class SessionManager {
  constructor() {
    this.users = new Map();
    this.sessions = new Map();
    this.initializingUsers = new Set();
    this.writeQueue = Promise.resolve();
    this.loadUsers();
  }

  loadUsers() {
    if (!fs.existsSync(USERS_FILE)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      if (!Array.isArray(saved)) throw new Error('users.json must contain an array');
      let migrated = false;
      for (const profile of saved.slice(0, MAX_USERS)) {
        if (!profile || !isValidUsername(profile.username) || (!profile.passwordHash && !profile.tokenHash)) continue;
        if (!Array.isArray(profile.contacts)) {
          if (profile.targetNumber && profile.contactName) {
            profile.contacts = [{
              id: crypto.randomBytes(12).toString('hex'), phoneNumber: normalizePhone(profile.targetNumber),
              contactName: String(profile.contactName), relationship: 'Friend',
              diaryTime: /^\d{2}:\d{2}$/.test(profile.diaryTime || '') ? profile.diaryTime : '23:45',
            }];
          } else profile.contacts = [];
          migrated = true;
        }
        delete profile.targetNumber; delete profile.contactName; delete profile.diaryTime;
        if (profile.passwordHash) delete profile.tokenHash;
        delete profile.geminiApiKey;
        profile.contacts = profile.contacts.filter((contact) => contact && safeContactId(contact.id)
          && /^\d{6,20}$/.test(contact.phoneNumber || '') && typeof contact.contactName === 'string'
          && /^\d{2}:\d{2}$/.test(contact.diaryTime || '')).map((contact) => ({
          id: contact.id, phoneNumber: contact.phoneNumber, contactName: contact.contactName.slice(0, 60),
          relationship: ['Partner', 'Friend', 'Parent', 'Sibling', 'Mentor'].includes(contact.relationship) ? contact.relationship : 'Friend', diaryTime: contact.diaryTime,
        }));
        this.users.set(profile.username.toLowerCase(), profile);
        if (!profile.passwordHash) migrated = true;
      }
      if (migrated) this.saveUsers().catch((error) => console.error('Could not persist users.json migration:', error.message));
      console.log(`Loaded ${this.users.size} saved user profile(s).`);
    } catch (error) {
      console.error('Could not load users.json; preserving a backup and starting with no loaded profiles:', error.message);
      try {
        const backupPath = `${USERS_FILE}.corrupt.${Date.now()}`;
        fs.renameSync(USERS_FILE, backupPath);
        console.warn(`Moved malformed users.json to ${path.basename(backupPath)}.`);
      } catch (backupError) {
        console.error('Could not back up malformed users.json:', backupError.message);
      }
      this.users.clear();
    }
  }

  saveUsers() {
    const operation = this.writeQueue.catch(() => {}).then(() => writeJsonAtomic(USERS_FILE, [...this.users.values()]));
    this.writeQueue = operation;
    return operation;
  }
  getProfile(username) { return isValidUsername(username) ? this.users.get(username.toLowerCase()) || null : null; }
  async createProfile(input = {}) {
    const username = String(input.username || '').trim();
    const password = input.password;
    if (!isValidUsername(username)) throw new Error('Username must use letters, numbers, or hyphens and start and end with a letter or number.');
    if (typeof password !== 'string' || password.length < 6 || password.length > 256) throw new Error('Password must be at least 6 characters.');
    if ([...this.users.keys()].some((key) => key.toLowerCase() === username.toLowerCase())) {
      const error = new Error('That username is already taken. Please choose another.'); error.status = 409; throw error;
    }
    if (this.users.size >= MAX_USERS) throw new Error(`The server is at its ${MAX_USERS}-user limit.`);
    const profile = { username, ...hashPassword(password), contacts: [], createdAt: new Date().toISOString() };
    this.users.set(username.toLowerCase(), profile);
    try { await this.saveUsers(); } catch (error) { this.users.delete(username.toLowerCase()); throw error; }
    return profile;
  }
  authenticate(username, password) {
    const profile = this.getProfile(username);
    return profile && typeof password === 'string' && password.length >= 6 && password.length <= 256
      && verifyPassword(password, profile.passwordHash) ? profile : null;
  }
  publicProfile(profile) { return { username: profile.username, contacts: profile.contacts.map((contact) => ({ ...contact })) }; }
  async createContact(profile, input = {}) {
    const phoneNumber = normalizePhone(input.phoneNumber);
    if (!/^\d{6,20}$/.test(phoneNumber)) throw new Error('Enter the contact phone number with country code using digits only.');
    const contactName = String(input.contactName || '').trim();
    if (!contactName || contactName.length > 60) throw new Error('Contact display name is required and must be 60 characters or fewer.');
    const allowed = ['Partner', 'Friend', 'Parent', 'Sibling', 'Mentor'];
    if (!allowed.includes(input.relationship)) throw new Error('Choose one of the supported relationship options.');
    const relationship = input.relationship;
    const diaryTime = String(input.diaryTime || '23:45');
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(diaryTime)) throw new Error('Diary time must use 24-hour HH:MM format.');
    if (profile.contacts.some((contact) => contact.phoneNumber === phoneNumber)) throw new Error('That phone number is already tracked.');
    const contact = { id: crypto.randomBytes(12).toString('hex'), phoneNumber, contactName, relationship, diaryTime };
    profile.contacts.push(contact);
    try { await this.saveUsers(); } catch (error) { profile.contacts = profile.contacts.filter((item) => item.id !== contact.id); throw error; }
    const dirs = contactPaths(profile.username, contact.id);
    fs.mkdirSync(dirs.logs, { recursive: true }); fs.mkdirSync(dirs.diaries, { recursive: true });
    return contact;
  }
  findContact(profile, id) { return safeContactId(id) ? profile.contacts.find((contact) => contact.id === id) || null : null; }
  createSession(profile) {
    const dataDirectory = userDataDirectory(profile.username);
    const logsDirectory = path.join(dataDirectory, 'logs');
    const diariesDirectory = path.join(dataDirectory, 'diaries');
    fs.mkdirSync(logsDirectory, { recursive: true }); fs.mkdirSync(diariesDirectory, { recursive: true });
    const session = { username: profile.username, clientId: getWhatsAppClientId(profile.username), client: null, clientStarted: false, stopping: false, manualDisconnect: false, authFailureActive: false,
      status: 'DISCONNECTED', errorMessage: null, qrDataUrl: null, qrWatchdog: null, qrReceived: false, readyReceived: false, initializationId: 0, initPromise: null, initializingPromise: null,
      disconnectCleanupPromise: null, diaryPromises: new Map(), generatingContacts: new Set(), diaryErrors: new Map(),
      monthlyPromises: new Map(), generatingMonthlyContacts: new Set(), monthlyErrors: new Map(),
      reconnectAttempts: 0, reconnectTimer: null, lastDiaryRun: new Map(), lastDiaryAttemptAt: new Map(), logsDirectory, diariesDirectory };
    this.sessions.set(profile.username.toLowerCase(), session);
    return session;
  }

  initializeClient(username) {
    const profile = this.getProfile(username);
    if (!profile) return Promise.reject(new Error('Account not found.'));
    let session = this.sessions.get(profile.username.toLowerCase());
    if (!session) session = this.createSession(profile);
    if (session.stopping) return Promise.reject(new Error('WhatsApp session is shutting down. Try again shortly.'));
    if (this.initializingUsers.has(profile.username.toLowerCase())) return session.initializingPromise || Promise.resolve(session);
    if (session.status === 'CONNECTED' || session.status === 'QR_READY' || session.clientStarted || session.initPromise || session.initializingPromise) return Promise.resolve(session);
    session.manualDisconnect = false;
    session.authFailureActive = false;
    if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    const initializationId = ++session.initializationId;
    this.initializingUsers.add(profile.username.toLowerCase());
    session.initializingPromise = (async () => {
      if (session.client) { await destroyWhatsAppClient(session.client, 'Could not close stale WhatsApp client'); session.client = null; }
      if (session.initializationId !== initializationId || session.manualDisconnect) return session;
      const client = new Client({ authStrategy: new LocalAuth({ clientId: session.clientId, dataPath: AUTH_DIRECTORY }),
        authTimeoutMs: 90000, qrMaxRetries: 5, webVersionCache: { type: 'none' }, puppeteer: { headless: true, executablePath: BROWSER_EXECUTABLE_PATH || undefined,
          timeout: 90000, protocolTimeout: 90000, args: PUPPETEER_ARGS } });
      session.client = client; session.status = 'INITIALIZING'; session.errorMessage = null; session.qrDataUrl = null; session.qrReceived = false; session.readyReceived = false;
      client.on('qr', safeEventCallback('qr', async (qr) => {
        if (session.client !== client || session.manualDisconnect) return;
        session.qrReceived = true;
        clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
        try {
          session.qrDataUrl = await withTimeout(qrcode.toDataURL(qr, { width: 320, margin: 2, color: { dark: '#000000', light: '#FFFFFF' } }), 10000, 'QR generation');
          session.status = 'QR_READY'; console.log(`QR code ready for ${profile.username}.`);
        } catch (error) { session.status = 'DISCONNECTED'; session.errorMessage = error.message; throw error; }
      }));
      client.on('ready', safeEventCallback('ready', () => {
        if (session.client !== client || session.manualDisconnect) return;
        session.readyReceived = true;
        clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
        session.clientStarted = true; session.status = 'CONNECTED'; session.errorMessage = null; session.qrDataUrl = null;
        session.reconnectAttempts = 0; console.log(`WhatsApp connected for ${profile.username}.`);
        const onTransportFailure = safeEventCallback('puppeteer transport', async (failure) => {
          if (session.client !== client || session.manualDisconnect || session.stopping || session.status !== 'CONNECTED') return;
          session.status = 'DISCONNECTED'; session.clientStarted = false;
          session.errorMessage = failure?.message || String(failure || 'WhatsApp browser page closed.');
          await this.cleanupClient(profile, session, client);
          this.scheduleReconnect(profile, session);
        });
        client.pupPage?.on('error', onTransportFailure);
        client.pupPage?.on('close', onTransportFailure);
        client.pupBrowser?.on('disconnected', onTransportFailure);
      }));
      client.on('authenticated', safeEventCallback('authenticated', () => { if (session.client === client) { session.status = 'AUTHENTICATED'; session.errorMessage = null; } }));
      client.on('auth_failure', safeEventCallback('auth_failure', async (message) => {
        if (session.client !== client) return;
        clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
        session.authFailureActive = true;
        session.clientStarted = false; session.status = 'DISCONNECTED'; session.errorMessage = String(message || 'WhatsApp authentication failed.'); session.qrDataUrl = null;
        await this.cleanupClient(profile, session, client);
      }));
      client.on('disconnected', safeEventCallback('disconnected', async (reason) => {
        if (session.client !== client) return;
        clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
        const reasonText = String(reason || 'WhatsApp disconnected.');
        session.clientStarted = false; session.status = 'DISCONNECTED'; session.errorMessage = reasonText; session.qrDataUrl = null;
        await this.cleanupClient(profile, session, client);
        if (!session.manualDisconnect && !session.authFailureActive && !/LOGOUT|logged out|logout/i.test(reasonText)) this.scheduleReconnect(profile, session);
      }));
      client.on('message_create', safeEventCallback('message_create', (msg) => session.client === client ? this.captureMessage(profile, session, msg) : undefined));
      client.on('error', safeEventCallback('error', async (error) => {
        if (session.client !== client) return;
        logProcessError(`WhatsApp client error for ${profile.username}`, error);
        if (session.status !== 'CONNECTED' || session.manualDisconnect || session.stopping) return;
        clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
        session.status = 'DISCONNECTED'; session.errorMessage = error?.message || String(error);
        await this.cleanupClient(profile, session, client);
        this.scheduleReconnect(profile, session);
      }));
      session.clientStarted = true;
      console.log(`Initializing WhatsApp for ${profile.username}...`);
      session.initPromise = (async () => {
        try {
          session.qrWatchdog = setTimeout(async () => {
            if (session.initializationId !== initializationId || session.client !== client || session.qrReceived || session.readyReceived) return;
            const timeoutError = new Error('QR timed out — tap Connect WhatsApp to retry');
            clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
            session.status = 'DISCONNECTED'; session.errorMessage = timeoutError.message; session.qrDataUrl = null; session.clientStarted = false;
            console.error(`[${new Date().toISOString()}] WhatsApp initialization watchdog for ${profile.username}: ${timeoutError.message}`);
            session.initializationId += 1;
            this.initializingUsers.delete(profile.username.toLowerCase());
            session.initializingPromise = null; session.initPromise = null; session.stopping = true; session.client = null;
            await destroyWhatsAppClient(client, `Timed-out WhatsApp client destroy for ${profile.username}`);
            session.stopping = false;
          }, 45000);
          session.qrWatchdog.unref?.();
          fs.mkdirSync(AUTH_DIRECTORY, { recursive: true });
          removeStaleChromiumSingletonFiles(getWhatsAppSessionDirectory(session));
          await whatsappCall('client.initialize', () => client.initialize(), 90000);
        }
        catch (error) {
          clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
          if (session.client !== client || session.initializationId !== initializationId) return;
          session.clientStarted = false; session.status = 'DISCONNECTED'; session.errorMessage = error.message || String(error);
          console.error(`Could not initialize WhatsApp for ${profile.username}:`, error.message);
          try { await this.cleanupClient(profile, session, client); } catch (cleanupError) { logProcessError('Failed WhatsApp startup cleanup', cleanupError); }
          if (session.disconnectCleanupPromise) { try { await session.disconnectCleanupPromise; } catch { /* cleanup already reported */ } }
          if (session.client === client) { session.client = null; session.stopping = false; }
          if (!session.manualDisconnect && !/LOGOUT|logged out|logout/i.test(session.errorMessage)) this.scheduleReconnect(profile, session);
        } finally { if (session.client === client && session.initializationId === initializationId) session.initPromise = null; }
      })();
      return session;
    })().catch((error) => {
      session.status = 'DISCONNECTED'; session.clientStarted = false; session.errorMessage = error.message || String(error);
      logProcessError(`WhatsApp startup for ${profile.username}`, error);
      return session;
    }).finally(() => { if (session.initializationId === initializationId) { session.initializingPromise = null; this.initializingUsers.delete(profile.username.toLowerCase()); } });
    return session.initializingPromise;
  }

  async cleanupClient(profile, session, client) {
    if (session.stopping) return;
    session.stopping = true;
    if (!session.disconnectCleanupPromise) session.disconnectCleanupPromise = (async () => {
      await destroyWhatsAppClient(client, 'WhatsApp client destroy');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try { fs.rmSync(getWhatsAppSessionDirectory(session), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
      catch (error) { logProcessError('WhatsApp auth cleanup', error); }
      if (session.client === client) { session.client = null; session.clientStarted = false; session.initPromise = null; session.qrDataUrl = null; }
    })().finally(() => { session.disconnectCleanupPromise = null; session.stopping = false; });
    await session.disconnectCleanupPromise;
  }

  scheduleReconnect(profile, session) {
    if (session.manualDisconnect || session.reconnectTimer || session.reconnectAttempts >= 3) return;
    const delays = [15000, 30000, 60000];
    const delay = delays[session.reconnectAttempts++];
    console.warn(`Scheduling WhatsApp reconnect for ${profile.username} in ${delay / 1000}s (attempt ${session.reconnectAttempts}/3).`);
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      if (session.manualDisconnect) return;
      this.initializeClient(profile.username).catch((error) => logProcessError('WhatsApp auto-reconnect', error));
    }, delay);
    session.reconnectTimer.unref?.();
  }
  connect(profile) {
    const session = this.sessions.get(profile.username.toLowerCase());
    if (session) session.reconnectAttempts = 0;
    return this.initializeClient(profile.username);
  }

  async captureMessage(profile, session, msg) {
    try {
      if (msg.from === 'status@broadcast') return;
      const chatId = msg.fromMe ? msg.to : msg.from;
      if (!chatId || chatId.endsWith('@g.us')) return;
      if (msg.fromMe && msg.to === msg.from && /^!(diary|monthly)(?:\s+(.+))?$/i.test(msg.body?.trim() || '')) {
        const match = msg.body.trim().match(/^!(diary|monthly)(?:\s+(.+))?$/i);
        const contacts = profile.contacts.filter((contact) => !match[2] || contact.contactName.toLowerCase() === match[2].trim().toLowerCase());
        for (const contact of contacts) {
          if (match[1].toLowerCase() === 'monthly') await this.generateAndSendMonthlyDiary(profile.username, contact.id, getTodayDateString().slice(0, 7));
          else await this.generateAndSendDiary(profile.username, contact.id, true);
        }
        return;
      }
      if (msg.from === msg.to || !msg.body || !msg.body.trim()) return;
      let resolvedContact = null;
      const exact = profile.contacts.find((contact) => chatId === `${contact.phoneNumber}@c.us`);
      if (exact) resolvedContact = exact;
      if (!resolvedContact) {
        try {
          const contact = await whatsappCall('msg.getContact', () => msg.getContact(), 15000);
          const number = normalizePhone(contact?.number);
          resolvedContact = profile.contacts.find((tracked) => tracked.phoneNumber === number) || null;
        } catch (error) { console.warn(`Could not resolve message contact for ${profile.username}:`, error.message); }
      }
      if (!resolvedContact) return;
      const sender = msg.fromMe ? 'Me' : resolvedContact.contactName;
      const cleanText = msg.body.replace(/\s*\r?\n\s*/g, ' ').trim();
      const dirs = contactPaths(profile.username, resolvedContact.id);
      fs.mkdirSync(dirs.logs, { recursive: true });
      fs.appendFileSync(path.join(dirs.logs, `${getTodayDateString()}.txt`), `[${getCurrentTimeString()}] ${sender}: ${cleanText}\n`, 'utf8');
    } catch (error) { console.error(`Could not process a message for ${profile.username}:`, error.message); }
  }

  async fetchTodaysChatHistory(profile, contactProfile, session, today) {
    const client = session.client;
    let chat = null;
    try { chat = await whatsappCall('client.getChatById', () => client.getChatById(`${contactProfile.phoneNumber}@c.us`), 15000); } catch { /* LID fallback below */ }
    if (!chat) {
      try {
        const chats = await whatsappCall('client.getChats', () => client.getChats(), 20000);
        for (const candidate of chats) {
          try {
            const contact = typeof candidate.getContact === 'function'
              ? await whatsappCall('chat.getContact', () => candidate.getContact(), 10000)
              : candidate.contact;
            if (normalizePhone(contact?.number) === contactProfile.phoneNumber) { chat = candidate; break; }
          } catch { /* skip unresolved chat */ }
        }
      } catch (error) { console.warn(`Could not search chats for ${profile.username}:`, error.message); }
    }
    if (!chat) return '';
    try {
      const messages = await whatsappCall('chat.fetchMessages', () => chat.fetchMessages({ limit: 150 }), 20000);
      const timestampMs = (message) => Number(message.timestamp) < 1e12 ? Number(message.timestamp) * 1000 : Number(message.timestamp);
      const todayMessages = messages.filter((message) => message.body?.trim() && Number.isFinite(Number(message.timestamp))
        && getDateStringInTimezone(new Date(timestampMs(message))) === today)
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
      const recovered = todayMessages.map((message) => {
        const date = new Date(timestampMs(message));
        const text = message.body.replace(/\s*\r?\n\s*/g, ' ').trim();
        return `[${getTimeStringInTimezone(date)}] ${message.fromMe ? 'Me' : contactProfile.contactName}: ${text}\n`;
      }).join('');
      if (recovered) {
        const dirs = contactPaths(profile.username, contactProfile.id);
        fs.mkdirSync(dirs.logs, { recursive: true });
        fs.writeFileSync(path.join(dirs.logs, `${today}.txt`), recovered, 'utf8');
      }
      return recovered.trim();
    } catch (error) { console.error(`Could not fetch today's history for ${profile.username}:`, error.message); return ''; }
  }

  async generateAndSendDiary(username, contactId, isManualTest = false) {
    const profile = this.getProfile(username);
    const contact = profile && this.findContact(profile, contactId);
    const session = this.sessions.get(String(username).toLowerCase());
    if (!profile || !contact || session?.status !== 'CONNECTED' || !session.client?.info?.wid) return false;
    if (session.generatingContacts.has(contactId)) return session.diaryPromises.get(contactId) || false;
    session.generatingContacts.add(contactId);
    const promise = (async () => {
      try {
        if (!ai) throw new Error('Diary generation is unavailable because the server Gemini API key is not configured.');
        const today = getTodayDateString();
        const dirs = contactPaths(profile.username, contact.id);
        fs.mkdirSync(dirs.logs, { recursive: true }); fs.mkdirSync(dirs.diaries, { recursive: true });
        const logPath = path.join(dirs.logs, `${today}.txt`);
        let chatLog = '';
        try { chatLog = fs.readFileSync(logPath, 'utf8').trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!chatLog) chatLog = await this.fetchTodaysChatHistory(profile, contact, session, today);
        if (!chatLog) {
          if (isManualTest) await whatsappCall('client.sendMessage', () => session.client.sendMessage(session.client.info.wid._serialized, `No messages logged with ${contact.contactName} today yet.`), 20000);
          session.diaryErrors.set(contactId, `No messages logged with ${contact.contactName} today yet.`);
          return false;
        }
        const promptTemplate = fs.readFileSync(path.join(__dirname, 'prompt.txt'), 'utf8');
        const guidance = relationshipGuidance(contact.relationship);
        const replacements = { CONTACT_NAME: contact.contactName, RELATIONSHIP: contact.relationship,
          RELATIONSHIP_GUIDANCE: guidance, DATE: today, CHAT_LOG: chatLog };
        let prompt = promptTemplate.replace(/\{\{(CONTACT_NAME|RELATIONSHIP|RELATIONSHIP_GUIDANCE|DATE|CHAT_LOG)\}\}/g, (_, key) => replacements[key]);
        if (!promptTemplate.includes('{{RELATIONSHIP}}') && !promptTemplate.includes('{{RELATIONSHIP_GUIDANCE}}')) {
          prompt += `\n\nRelationship context: ${contact.relationship}. ${guidance}`;
        }
        let result;
        try {
          result = await withTimeout(ai.models.generateContent({ model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', contents: prompt }), 45000, 'Gemini request');
        } catch (error) {
          const statusCode = Number(error.status || error.statusCode || error.code);
          const errorText = `${error.message || ''} ${error.status || ''} ${error.code || ''}`;
          if (statusCode === 429 || /RESOURCE_EXHAUSTED|\b429\b/i.test(errorText)) throw new Error('Gemini rate limit reached. Please wait before retrying.');
          if (statusCode === 503 || /UNAVAILABLE|\b503\b/i.test(errorText)) throw new Error('Gemini is temporarily unavailable. Please retry shortly.');
          throw error;
        }
        const diary = (result.text || '').trim();
        if (!diary) throw new Error('Gemini returned an empty diary entry.');
        fs.writeFileSync(path.join(dirs.diaries, `${today}.md`), `# Diary — ${today} (with ${contact.contactName})\n\n${diary}\n`, 'utf8');
        await whatsappCall('client.sendMessage', () => session.client.sendMessage(session.client.info.wid._serialized, `📖 *Daily Diary — ${today} · ${contact.contactName}*\n\n${diary}`), 20000);
        session.diaryErrors.delete(contactId);
        console.log(`Diary generated and sent for ${username}/${contact.id} on ${today}.`);
        return true;
      } catch (error) {
        session.diaryErrors.set(contactId, error.message || 'Diary generation failed.');
        console.error(`Could not generate diary for ${username}/${contactId}:`, error.message);
        return false;
      } finally { session.diaryPromises.delete(contactId); session.generatingContacts.delete(contactId); }
    })();
    session.diaryPromises.set(contactId, promise);
    return promise;
  }

  async generateAndSendMonthlyDiary(username, contactId, yearMonth) {
    const profile = this.getProfile(username);
    const contact = profile && this.findContact(profile, contactId);
    const session = this.sessions.get(String(username).toLowerCase());
    const month = String(yearMonth || getTodayDateString().slice(0, 7));
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Choose a month in YYYY-MM format.');
    if (!profile || !contact || session?.status !== 'CONNECTED' || !session.client?.info?.wid) return false;
    const key = `${contactId}:${month}`;
    if (session.generatingMonthlyContacts.has(key)) return session.monthlyPromises.get(key) || false;
    session.generatingMonthlyContacts.add(key);
    const promise = (async () => {
      try {
        if (!ai) throw new Error('Diary generation is unavailable because the server Gemini API key is not configured.');
        const dirs = contactPaths(profile.username, contact.id);
        fs.mkdirSync(dirs.diaries, { recursive: true }); fs.mkdirSync(dirs.logs, { recursive: true });
        const datesFor = (directory, extension) => fs.existsSync(directory)
          ? fs.readdirSync(directory).filter((name) => new RegExp(`^${month}-\d{2}\.${extension}$`).test(name)).sort()
          : [];
        let entries = datesFor(dirs.diaries, 'md').map((name) => ({ date: name.slice(0, 10), text: fs.readFileSync(path.join(dirs.diaries, name), 'utf8').trim() })).filter((item) => item.text);
        let source = 'daily diaries';
        if (!entries.length) {
          source = 'chat logs';
          entries = datesFor(dirs.logs, 'txt').map((name) => ({ date: name.slice(0, 10), text: fs.readFileSync(path.join(dirs.logs, name), 'utf8').trim() })).filter((item) => item.text);
        }
        if (!entries.length) throw new Error(`No saved diaries or chat logs were found for ${month} with ${contact.contactName}.`);
        const monthlySource = entries.sort((a, b) => a.date.localeCompare(b.date)).map((item) => `Date: ${item.date}\n${item.text}`).join('\n\n');
        const prompt = `Write a warm, cohesive first-person monthly diary reflection about my relationship with ${contact.contactName} (${contact.relationship}). Use approximately 15–20 natural lines. Reflect on the month's highlights, recurring themes, what I learned or how I grew, and end with a positive, grounded outlook. Stay faithful to the material; do not invent events. Output only the reflection, without a title or commentary.\n\nMonth: ${month}\nSource: ${source}\n\n${monthlySource}`;
        let result;
        try {
          result = await withTimeout(ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: prompt }), 45000, 'Gemini monthly request');
        } catch (error) {
          const statusCode = Number(error.status || error.statusCode || error.code);
          const errorText = `${error.message || ''} ${error.status || ''} ${error.code || ''}`;
          if (statusCode === 429 || /RESOURCE_EXHAUSTED|\b429\b/i.test(errorText)) throw new Error('Gemini rate limit reached. Please wait before retrying.');
          if (statusCode === 503 || /UNAVAILABLE|\b503\b/i.test(errorText)) throw new Error('Gemini is temporarily unavailable. Please retry shortly.');
          throw error;
        }
        const reflection = (result.text || '').trim();
        if (!reflection) throw new Error('Gemini returned an empty monthly reflection.');
        const outputPath = path.join(dirs.diaries, `monthly-${month}.md`);
        fs.writeFileSync(outputPath, `# Monthly diary — ${month} (with ${contact.contactName})\n\n${reflection}\n`, 'utf8');
        await whatsappCall('client.sendMessage monthly diary', () => session.client.sendMessage(session.client.info.wid._serialized, `📖 *Monthly Diary — ${month} · ${contact.contactName}*\n\n${reflection}`), 20000);
        session.monthlyErrors.delete(key);
        console.log(`Monthly diary generated and sent for ${username}/${contact.id} for ${month}.`);
        return true;
      } catch (error) {
        session.monthlyErrors.set(key, error.message || 'Monthly diary generation failed.');
        console.error(`Could not generate monthly diary for ${username}/${contactId}/${month}:`, error.message);
        return false;
      } finally { session.monthlyPromises.delete(key); session.generatingMonthlyContacts.delete(key); }
    })();
    session.monthlyPromises.set(key, promise);
    return promise;
  }

  status(username) {
    const session = this.sessions.get(String(username).toLowerCase());
    const status = session?.status || 'DISCONNECTED';
    const state = ({ DISCONNECTED: 'disconnected', INITIALIZING: 'initializing', QR_READY: 'qr', AUTHENTICATED: 'authenticated', CONNECTED: 'ready' })[status] || 'disconnected';
    const lastError = session?.errorMessage || null;
    return { status, state, qrDataUrl: session?.qrDataUrl || null, lastError, errorMessage: lastError };
  }
  async disconnect(profile) {
    const key = profile.username.toLowerCase();
    const session = this.sessions.get(key);
    if (!session) return;
    session.manualDisconnect = true;
    clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
    if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    session.stopping = true;
    if (session.initializingPromise) { try { await session.initializingPromise; } catch { /* retry cleanup below */ } }
    const client = session.client;
    if (client) {
      try { await whatsappCall('client.logout', () => client.logout(), 15000); } catch (error) { logProcessError(`Logout failed for ${profile.username}`, error); }
      await destroyWhatsAppClient(client, `Could not destroy client for ${profile.username}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    try { fs.rmSync(getWhatsAppSessionDirectory(session), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { console.warn(`Could not remove auth files for ${profile.username}:`, error.message); }
    session.client = null; session.status = 'DISCONNECTED'; session.clientStarted = false; session.qrDataUrl = null; session.errorMessage = null;
    session.stopping = false;
  }
  async removeContact(profile, contact) {
    const originalContacts = profile.contacts;
    profile.contacts = originalContacts.filter((item) => item.id !== contact.id);
    try { await this.saveUsers(); } catch (error) { profile.contacts = originalContacts; throw error; }
    const dirs = contactPaths(profile.username, contact.id);
    for (const dir of [dirs.logs, dirs.diaries]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { console.warn('Could not remove contact files:', error.message); }
    }
  }
  async deleteUser(profile) {
    await this.disconnect(profile);
    const key = profile.username.toLowerCase();
    const session = this.sessions.get(key);
    this.sessions.delete(key); this.users.delete(key);
    try { await this.saveUsers(); } catch (error) { this.users.set(key, profile); if (session) this.sessions.set(key, session); throw error; }
    try { fs.rmSync(userDataDirectory(profile.username), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { console.error(`Could not remove local data:`, error.message); }
  }
  async shutdownClients() {
    for (const session of this.sessions.values()) {
      session.manualDisconnect = true;
      clearTimeout(session.qrWatchdog); session.qrWatchdog = null;
      if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
      if (session.client) {
        await destroyWhatsAppClient(session.client, 'WhatsApp shutdown cleanup');
        session.client = null; session.status = 'DISCONNECTED'; session.clientStarted = false;
      }
    }
  }
  async restoreUsers() {
    const profiles = [...this.users.values()];
    for (let index = 0; index < profiles.length; index += 1) {
      try { await this.connect(profiles[index]); }
      catch (error) { logProcessError(`Restore WhatsApp session for ${profiles[index].username}`, error); }
      if (index < profiles.length - 1) await new Promise((resolve) => setTimeout(resolve, 4000));
    }
  }
}

const manager = new SessionManager();
const app = express();
app.disable('x-powered-by');
function noStoreApiResponse(req, res, next) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
}
app.use(['/api/me', '/api/whatsapp'], noStoreApiResponse);
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function requireAuth(req, res, next) {
  const username = verifySession(parseCookies(req.headers.cookie).diary_session);
  const profile = username && manager.getProfile(username);
  if (!profile) return res.status(401).json({ error: 'Please sign in to continue.' });
  req.user = profile;
  next();
}
function issueSession(res, username) {
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  res.cookie('diary_session', signSession(username, expiresAt), { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000 });
}
function asyncHandler(handler) { return (req, res, next) => Promise.resolve().then(() => handler(req, res, next)).catch(next); }
const authRateWindows = new Map();
function authRateLimit(maxAttempts, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.path}:${req.socket.remoteAddress || 'unknown'}`;
    let record = authRateWindows.get(key);
    if (!record || record.resetAt <= now) record = { count: 0, resetAt: now + windowMs };
    record.count += 1; authRateWindows.set(key, record);
    if (authRateWindows.size > 2000) {
      for (const [storedKey, stored] of authRateWindows) if (stored.resetAt <= now) authRateWindows.delete(storedKey);
    }
    if (record.count > maxAttempts) return res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
    next();
  };
}
const limitLogin = authRateLimit(10, 15 * 60 * 1000);
const limitRegister = authRateLimit(5, 60 * 60 * 1000);

app.get('/api/config', (req, res) => res.json({ timezone: TIMEZONE, maxUsers: MAX_USERS }));
app.post('/api/auth/register', limitRegister, asyncHandler(async (req, res) => {
  try { const profile = await manager.createProfile(req.body || {}); issueSession(res, profile.username); res.status(201).json(manager.publicProfile(profile)); }
  catch (error) {
    const duplicate = error.status === 409 || /already taken/i.test(error.message || '');
    const inputError = /Username|Password|already registered|user limit/i.test(error.message || '');
    if (!inputError) logProcessError('Account registration', error);
    res.status(duplicate ? 409 : inputError ? 400 : 500).json({ error: duplicate ? 'That username is already taken. Please choose another.' : inputError ? error.message : 'Account could not be created. Please retry.' });
  }
}));
app.post('/api/auth/login', limitLogin, (req, res) => {
  const profile = manager.authenticate(req.body?.username, req.body?.password);
  if (!profile) return res.status(401).json({ error: 'Invalid username or password.' });
  issueSession(res, profile.username); res.json(manager.publicProfile(profile));
});
app.post('/api/auth/migrate', limitLogin, asyncHandler(async (req, res) => {
  const profile = manager.getProfile(req.body?.username);
  const legacyToken = req.body?.legacyToken;
  const password = req.body?.password;
  if (!profile || profile.passwordHash || typeof legacyToken !== 'string' || typeof password !== 'string' || password.length < 6 || password.length > 256) {
    return res.status(401).json({ error: 'Could not migrate this account. Sign in with your existing account access key and choose a password of at least 6 characters.' });
  }
  const suppliedHash = crypto.createHash('sha256').update(legacyToken).digest();
  const expectedHash = Buffer.from(profile.tokenHash || '', 'hex');
  if (suppliedHash.length !== expectedHash.length || !crypto.timingSafeEqual(suppliedHash, expectedHash)) return res.status(401).json({ error: 'Existing account access key is invalid.' });
  const oldTokenHash = profile.tokenHash;
  Object.assign(profile, hashPassword(password));
  delete profile.tokenHash;
  try { await manager.saveUsers(); } catch (error) {
    delete profile.passwordHash; profile.tokenHash = oldTokenHash;
    res.status(500).json({ error: 'Could not save the account password. Please retry.' }); return;
  }
  issueSession(res, profile.username);
  res.json(manager.publicProfile(profile));
}));
app.post('/api/auth/logout', (req, res) => { res.clearCookie('diary_session', { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', path: '/' }); res.json({ ok: true }); });
app.get('/api/me', requireAuth, (req, res) => {
  const whatsapp = manager.status(req.user.username);
  res.json({ ...manager.publicProfile(req.user), state: whatsapp.state, qrDataUrl: whatsapp.qrDataUrl, lastError: whatsapp.lastError, whatsapp });
});
app.post('/api/whatsapp/connect', requireAuth, (req, res) => {
  manager.connect(req.user).catch((error) => logProcessError(`WhatsApp connect request for ${req.user.username}`, error));
  const whatsapp = manager.status(req.user.username);
  res.status(202).json({ status: whatsapp.status, state: whatsapp.state, qrDataUrl: whatsapp.qrDataUrl, lastError: whatsapp.lastError });
});
app.post('/api/whatsapp/disconnect', requireAuth, asyncHandler(async (req, res) => { await manager.disconnect(req.user); res.json({ ok: true, status: 'DISCONNECTED', state: 'disconnected' }); }));
app.post('/api/contacts', requireAuth, asyncHandler(async (req, res) => {
  try { const contact = await manager.createContact(req.user, req.body || {}); res.status(201).json(contact); }
  catch (error) {
    const inputError = /phone number|display name|relationship|Diary time|already tracked/i.test(error.message || '');
    if (!inputError) logProcessError('Contact creation', error);
    res.status(inputError ? 400 : 500).json({ error: inputError ? error.message : 'Contact could not be added. Please retry.' });
  }
}));
app.delete('/api/contacts/:contactId', requireAuth, asyncHandler(async (req, res) => {
  const contact = manager.findContact(req.user, req.params.contactId);
  if (!contact) return res.status(404).json({ error: 'Contact not found.' });
  await manager.removeContact(req.user, contact); res.json({ ok: true });
}));
app.post('/api/contacts/:contactId/trigger', requireAuth, asyncHandler(async (req, res) => {
  const contact = manager.findContact(req.user, req.params.contactId);
  if (!contact) return res.status(404).json({ error: 'Contact not found.' });
  if (manager.status(req.user.username).status !== 'CONNECTED') return res.status(409).json({ error: 'Connect WhatsApp before generating a diary.' });
  const generated = await manager.generateAndSendDiary(req.user.username, contact.id, true);
  if (!generated) return res.status(502).json({ error: manager.sessions.get(req.user.username.toLowerCase())?.diaryErrors.get(contact.id) || 'Diary could not be generated. Please retry shortly.' });
  res.json({ ok: true });
}));
app.post('/api/contacts/:contactId/monthly', requireAuth, asyncHandler(async (req, res) => {
  const contact = manager.findContact(req.user, req.params.contactId);
  if (!contact) return res.status(404).json({ error: 'Contact not found.' });
  if (manager.status(req.user.username).status !== 'CONNECTED') return res.status(409).json({ error: 'Connect WhatsApp before generating a monthly diary.' });
  const yearMonth = String(req.body?.yearMonth || getTodayDateString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) return res.status(400).json({ error: 'Choose a month in YYYY-MM format.' });
  const generated = await manager.generateAndSendMonthlyDiary(req.user.username, contact.id, yearMonth);
  if (!generated) return res.status(502).json({ error: manager.sessions.get(req.user.username.toLowerCase())?.monthlyErrors.get(`${contact.id}:${yearMonth}`) || 'Monthly diary could not be generated. Please retry shortly.' });
  res.json({ ok: true });
}));
app.delete('/api/account', requireAuth, asyncHandler(async (req, res) => {
  const username = req.user.username;
  await manager.deleteUser(req.user);
  res.clearCookie('diary_session', { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', path: '/' });
  res.json({ ok: true, message: 'Your account has been disconnected and permanently deleted.' });
}));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const malformedJson = error instanceof SyntaxError && Object.prototype.hasOwnProperty.call(error, 'body');
  const status = malformedJson ? 400 : (Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500);
  logProcessError(`HTTP ${req.method} ${req.path}`, error);
  res.status(status).json({ error: malformedJson ? 'Malformed JSON request body.' : status === 400 ? 'Invalid request.' : 'The server could not complete this request.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`WhatsApp Diary dashboard listening on port ${PORT}.`);
  manager.restoreUsers().catch((error) => console.error('Could not restore WhatsApp sessions:', error.message));
});
server.on('error', (error) => logProcessError('HTTP server error', error));
const cronTask = cron.schedule('* * * * *', async () => {
  try {
    const today = getTodayDateString(); const currentTime = getCurrentTimeString();
    for (const profile of manager.users.values()) {
      const session = manager.sessions.get(profile.username.toLowerCase());
      if (session?.status !== 'CONNECTED') continue;
      for (const contact of profile.contacts) {
        const lastAttempt = session.lastDiaryAttemptAt.get(contact.id) || 0;
        if (contact.diaryTime <= currentTime && session.lastDiaryRun.get(contact.id) !== today && Date.now() - lastAttempt >= 5 * 60 * 1000) {
          session.lastDiaryAttemptAt.set(contact.id, Date.now());
          const generated = await manager.generateAndSendDiary(profile.username, contact.id, false);
          if (generated) session.lastDiaryRun.set(contact.id, today);
        }
        if (!session.lastDiaryRun.has(contact.id)) session.lastDiaryRun.set(contact.id, null);
      }
    }
  } catch (error) { logProcessError('Diary scheduler tick', error); }
}, { timezone: TIMEZONE });

let shutdownStarted = false;
async function gracefulShutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`${signal} received; stopping HTTP, cron, and WhatsApp clients gracefully.`);
  cronTask.stop();
  const forceClose = setTimeout(() => { try { server.closeAllConnections?.(); } catch (error) { logProcessError('HTTP forced close', error); } }, 30000);
  forceClose.unref?.();
  server.close((error) => { if (error) logProcessError('HTTP server shutdown', error); });
  try { await manager.shutdownClients(); } catch (error) { logProcessError('Application shutdown', error); }
}
process.on('SIGINT', () => { gracefulShutdown('SIGINT').catch((error) => logProcessError('SIGINT shutdown', error)); });
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM').catch((error) => logProcessError('SIGTERM shutdown', error)); });
