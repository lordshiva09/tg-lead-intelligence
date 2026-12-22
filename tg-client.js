/**
 * Telegram MTProto Client Helper
 * Uses GramJS (telegram package) to search public channels/groups/users and extract bio.
 * Direct MTProto Auth Methods (sendCode + Api.auth.SignIn)
 * 
 * Features:
 * 1. Targeted Sub-Query Generator (e.g. 'DmplayA' -> 'DmplayA', 'Dmplay_A', 'Dmplay A', 'Dmplay Aru', etc.)
 * 2. Prefix & Suffix Expansion (e.g. 'Admplay' -> 'Admplay', 'A Dmplay', 'A_Dmplay')
 * 3. Strict Relevance Filter (Ensures only exact matching handles/bios are returned, no unrelated agents)
 */
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const QRCode = require('qrcode');
const fs = require('node:fs');
const path = require('node:path');

const API_ID = Number(process.env.TG_API_ID) || 35214728;
const API_HASH = (process.env.TG_API_HASH || '1c6cabbf505e62c4c0bdb1ca1f199213').trim();
const SESSION_FILE = path.join(__dirname, 'data', 'tg_session.txt');

let client = null;
let isConnected = false;
let initPromise = null;
let ignoreEnvSession = false;
let qrPollInFlight = false;

let loginState = {
  status: 'idle', // idle | code_sent | qr_pending | 2fa_required | authenticated | error
  phone: '',
  phoneCodeHash: '',
  codeDeliveryType: '',
  nextType: '',
  timeout: 60,
  qrUrl: '',
  qrExpires: 0,
  twoFaHint: '',
  error: null
};

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]);
}

function getClientOptions(useWSS = true) {
  return {
    connectionRetries: 3,
    retryDelay: 800,
    timeout: 12,
    useWSS,
    deviceModel: 'Desktop',
    systemVersion: 'Windows 10',
    appVersion: '4.16.3 x64',
    langCode: 'en',
    systemLangCode: 'en-US'
  };
}

function getSavedSession() {
  if (!ignoreEnvSession && process.env.TG_SESSION && process.env.TG_SESSION.trim()) {
    return process.env.TG_SESSION.trim();
  }
  try {
    if (fs.existsSync(SESSION_FILE)) {
      return fs.readFileSync(SESSION_FILE, 'utf8').trim();
    }
  } catch (e) {
    console.error('Error reading session file:', e.message);
  }
  return '';
}

function saveSession(sessionStr) {
  try {
    const dir = path.dirname(SESSION_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SESSION_FILE, sessionStr, 'utf8');
  } catch (e) {
    console.error('Error saving session file:', e.message);
  }
}

async function createAndConnectClient(sessionStr = '') {
  const tryConnect = async (useWSS) => {
    const c = new TelegramClient(new StringSession(sessionStr), API_ID, API_HASH, getClientOptions(useWSS));
    await withTimeout(c.connect(), 18000, `MTProto connect timed out (port ${useWSS ? 443 : 80})`);
    return c;
  };

  try {
    return await tryConnect(true);
  } catch (err443) {
    // Do not retry port 80 if the session itself is corrupted/duplicated
    if (/AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|406/i.test(err443.message)) {
      throw err443;
    }
    console.warn(`[Telegram MTProto] Port 443 connect notice (${err443.message}), falling back to port 80...`);
    return await tryConnect(false);
  }
}

async function initClient() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const sessionStr = getSavedSession();
    try {
      client = await createAndConnectClient(sessionStr);
      const authorized = sessionStr ? await withTimeout(client.isUserAuthorized(), 10000, 'Auth check timed out') : false;
      if (authorized) {
        isConnected = true;
        loginState.status = 'authenticated';
        try {
          const me = await withTimeout(client.getMe(), 8000, 'getMe timed out');
          if (me?.phone) loginState.phone = '+' + me.phone.replace(/^\+/, '');
          else if (me?.username) loginState.phone = '@' + me.username;
        } catch (e) {}
        console.log('✅ Telegram MTProto Client connected & authorized with saved session!');
      } else {
        isConnected = false;
        if (sessionStr) {
          console.warn('⚠️ Saved session is no longer authorized. Resetting to clean session...');
          ignoreEnvSession = true;
          saveSession('');
          try { await client.disconnect(); } catch (e) {}
          client = await createAndConnectClient('');
        }
        console.log('⚠️ Telegram MTProto Client connected, waiting for authentication.');
      }
    } catch (err) {
      console.error('Telegram MTProto connect error:', err.message);
      isConnected = false;
      if (/AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|406/i.test(err.message)) {
        console.warn('⚠️ Stale or duplicated Telegram session detected. Resetting to clean session...');
        ignoreEnvSession = true;
        saveSession('');
        try { if (client) await client.disconnect(); } catch (e) {}
        try {
          client = await createAndConnectClient('');
          console.log('✅ Reconnected with clean session, ready for authentication.');
        } catch (connErr) {
          console.error('Error connecting with clean session:', connErr.message);
        }
      }
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

async function ensureFreshUnauthorizedClient() {
  if (initPromise) {
    await initPromise;
  }
  if (!client || !client.connected || loginState.status === 'error') {
    try { if (client) await client.disconnect(); } catch (e) {}
    client = await createAndConnectClient('');
  }
}

async function finalizeAuth(user) {
  const sessionStr = client.session.save();
  ignoreEnvSession = false;
  saveSession(sessionStr);
  isConnected = true;
  loginState.status = 'authenticated';
  loginState.error = null;
  loginState.qrUrl = '';
  loginState.qrExpires = 0;
  loginState.twoFaHint = '';

  let me = user;
  if (!me) {
    try {
      me = await withTimeout(client.getMe(), 8000, 'getMe timed out');
    } catch (e) {}
  }
  if (me?.phone) {
    loginState.phone = '+' + String(me.phone).replace(/^\+/, '');
  } else if (me?.username) {
    loginState.phone = '@' + me.username;
  }

  console.log('\n=========================================');
  console.log('🎉 TELEGRAM LOGIN SUCCESSFUL!');
  console.log('Copy this session for Render Environment Variable TG_SESSION:');
  console.log(sessionStr);
  console.log('=========================================\n');

  return {
    ok: true,
    status: 'authenticated',
    isConnected: true,
    message: 'Successfully logged in to Telegram!',
    session: sessionStr,
    phone: loginState.phone
  };
}

function formatTelegramAuthError(err) {
  const raw = err?.errorMessage || err?.message || 'Unknown Telegram error';
  const floodMatch = raw.match(/FLOOD_WAIT_(\d+)/i) || raw.match(/wait of (\d+) seconds/i);
  if (floodMatch) {
    const secs = floodMatch[1];
    const mins = Math.ceil(Number(secs) / 60);
    return `Telegram Rate Limit (${secs}s / ~${mins} min wait). Render par OTP ke bajaye "QR Code Scan" tab use karein — usme wait nahi lagta!`;
  }
  if (/PHONE_NUMBER_INVALID/i.test(raw)) {
    return 'Invalid Phone Number! Kripya country code ke sath sahi number daalein (e.g. +919876543210).';
  }
  if (/PHONE_NUMBER_BANNED/i.test(raw)) {
    return 'Ye Telegram number banned hai. Kripya doosra active Telegram number use karein.';
  }
  if (/SEND_CODE_UNAVAILABLE/i.test(raw)) {
    return 'Telegram ne is cloud IP par OTP delivery block ki hai (SEND_CODE_UNAVAILABLE). Kripya "QR Code Scan" ya "Paste TG_SESSION" tab use karein!';
  }
  if (/PHONE_CODE_INVALID/i.test(raw)) {
    return 'Galat OTP code! Kripya Telegram app me aaya hua sahi code daalein.';
  }
  if (/PHONE_CODE_EXPIRED/i.test(raw)) {
    return 'OTP code expire ho gaya hai! Kripya "Change Phone" dabakar naya code bhejein.';
  }
  if (/PASSWORD_HASH_INVALID/i.test(raw)) {
    return 'Galat 2FA password! Kripya apna sahi Telegram Two-Step Verification password daalein.';
  }
  if (/API_ID_INVALID|API_ID_PUBLISHED_FLOOD/i.test(raw)) {
    return `Telegram API credentials error (${raw}). Kripya Render Environment Variables me apni TG_API_ID / TG_API_HASH set karein ya QR login try karein.`;
  }
  return raw;
}

function describeSentCode(sentResult) {
  const typeName = sentResult?.type?.className || '';
  const length = sentResult?.type?.length || 5;

  if (typeName === 'auth.SentCodeTypeApp') {
    return {
      deliveryType: 'app',
      blocked: false,
      message: `✅ ${length}-digit OTP aapke official Telegram App me bhej diya gaya hai! (Phone ke SMS me nahi, Telegram App ki "Telegram" chat me dekhein)`
    };
  }
  if (typeName === 'auth.SentCodeTypeSms') {
    return {
      deliveryType: 'sms',
      blocked: false,
      message: `✅ ${length}-digit OTP SMS ke jariye aapke phone par bhej diya gaya hai!`
    };
  }
  if (typeName === 'auth.SentCodeTypeCall' || typeName === 'auth.SentCodeTypeMissedCall' || typeName === 'auth.SentCodeTypeFlashCall') {
    return {
      deliveryType: 'call',
      blocked: false,
      message: `📞 Telegram aapko phone call / missed call se ${length}-digit code bhej raha hai!`
    };
  }
  if (typeName === 'auth.SentCodeTypeEmailCode') {
    return {
      deliveryType: 'email',
      blocked: false,
      message: `📧 OTP aapke registered email (${sentResult.type.emailPattern || 'email'}) par bheja gaya hai!`
    };
  }
  if (typeName === 'auth.SentCodeTypeFragmentSms') {
    return {
      deliveryType: 'fragment',
      blocked: false,
      message: `🔐 Ye Fragment anonymous number hai. Code dekhne ke liye Fragment (${sentResult.type.url || 'fragment.com'}) open karein.`
    };
  }
  if (typeName === 'auth.SentCodeTypeFirebaseSms') {
    return {
      deliveryType: 'firebase_blocked',
      blocked: true,
      message: '⚠️ Telegram ne is cloud server par Firebase app verification maanga hai jo browser/Render par possible nahi hai. Kripya upar "📱 QR Code Scan" tab se login karein!'
    };
  }
  if (typeName === 'auth.SentCodeTypeSetUpEmailRequired') {
    return {
      deliveryType: 'email_setup_required',
      blocked: true,
      message: '⚠️ Telegram ne email setup verification maanga hai. Kripya "📱 QR Code Scan" tab se login karein!'
    };
  }
  return {
    deliveryType: typeName || 'unknown',
    blocked: false,
    message: '✅ OTP request sent! Apna Telegram App / SMS check karein.'
  };
}

// 1. Send OTP code directly via Api.auth.SendCode
async function sendAuthCode(phone) {
  if (!phone) throw new Error('Phone number is required');

  let cleanPhone = phone.trim().replace(/[\s\-\(\)]/g, '');
  if (!cleanPhone.startsWith('+')) {
    if (cleanPhone.length === 10) {
      cleanPhone = '+91' + cleanPhone;
    } else {
      cleanPhone = '+' + cleanPhone;
    }
  }
  if (!/^\+\d{8,15}$/.test(cleanPhone)) {
    throw new Error('Invalid Phone Number! Country code ke sath daalein (e.g. +919876543210)');
  }

  loginState.phone = cleanPhone;
  loginState.error = null;

  try {
    await ensureFreshUnauthorizedClient();
    console.log(`[Telegram Auth] Requesting code for phone: ${cleanPhone}...`);

    const sendPromise = client.invoke(
      new Api.auth.SendCode({
        phoneNumber: cleanPhone,
        apiId: API_ID,
        apiHash: API_HASH,
        settings: new Api.CodeSettings({
          allowFlashcall: false,
          currentNumber: false,
          allowAppHash: false
        })
      })
    );

    const res = await withTimeout(
      sendPromise,
      25000,
      'Telegram OTP request timed out (25s). Render par agar OTP block ho raha hai to "📱 QR Code Scan" tab use karein!'
    );

    if (res instanceof Api.auth.SentCodeSuccess) {
      return await finalizeAuth(res.authorization?.user);
    }

    loginState.phoneCodeHash = res.phoneCodeHash;
    loginState.nextType = res.nextType ? res.nextType.className : '';
    loginState.timeout = res.timeout || 60;

    const desc = describeSentCode(res);
    loginState.codeDeliveryType = desc.deliveryType;
    loginState.status = desc.blocked ? 'error' : 'code_sent';

    console.log(`[Telegram Auth] SendCode result type: ${res?.type?.className}, nextType: ${loginState.nextType}`);

    if (desc.blocked) {
      throw new Error(desc.message);
    }

    return {
      ok: true,
      message: desc.message,
      deliveryType: desc.deliveryType,
      isCodeViaApp: desc.deliveryType === 'app',
      canResend: !!loginState.nextType,
      nextType: loginState.nextType,
      timeout: loginState.timeout,
      phone: cleanPhone
    };
  } catch (err) {
    const friendly = formatTelegramAuthError(err);
    console.error('[Telegram Auth Error]:', err.message, '->', friendly);
    loginState.error = friendly;
    loginState.status = 'error';

    if (/AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED|406/i.test(err.message)) {
      ignoreEnvSession = true;
      saveSession('');
      try { if (client) await client.disconnect(); } catch (e) {}
      client = null;
    }

    throw new Error(friendly);
  }
}

// 1b. Resend OTP (fallback e.g. to SMS / Call if App code didn't arrive)
async function resendAuthCode() {
  if (!client || !loginState.phone || !loginState.phoneCodeHash) {
    throw new Error('Pehle phone number daalkar Send Code par click karein.');
  }
  try {
    const res = await withTimeout(
      client.invoke(
        new Api.auth.ResendCode({
          phoneNumber: loginState.phone,
          phoneCodeHash: loginState.phoneCodeHash
        })
      ),
      20000,
      'Resend OTP timed out. Kripya QR Code Scan tab try karein.'
    );

    if (res instanceof Api.auth.SentCodeSuccess) {
      return await finalizeAuth(res.authorization?.user);
    }

    loginState.phoneCodeHash = res.phoneCodeHash;
    loginState.nextType = res.nextType ? res.nextType.className : '';
    loginState.timeout = res.timeout || 60;
    const desc = describeSentCode(res);
    loginState.codeDeliveryType = desc.deliveryType;
    loginState.status = 'code_sent';

    return {
      ok: true,
      message: desc.message,
      deliveryType: desc.deliveryType,
      canResend: !!loginState.nextType,
      phone: loginState.phone
    };
  } catch (err) {
    const friendly = formatTelegramAuthError(err);
    throw new Error(friendly);
  }
}

// 2. Verify OTP and/or 2FA Password
async function verifyAuthCode(code, password = '') {
  if (!client) throw new Error('Client not initialized');

  try {
    let result;

    if (loginState.status === '2fa_required') {
      if (!password) {
        throw new Error('2FA_PASSWORD_REQUIRED');
      }
      result = await withTimeout(
        client.signInWithPassword(
          { apiId: API_ID, apiHash: API_HASH },
          {
            password: async () => password,
            onError: (e) => { throw e; }
          }
        ),
        20000,
        '2FA verification timed out.'
      );
      return await finalizeAuth(result);
    }

    if (!loginState.phoneCodeHash) throw new Error('Please request code first');
    if (!code) throw new Error('OTP code is required');

    try {
      result = await withTimeout(
        client.invoke(
          new Api.auth.SignIn({
            phoneNumber: loginState.phone,
            phoneCodeHash: loginState.phoneCodeHash,
            phoneCode: String(code).trim()
          })
        ),
        20000,
        'OTP verification timed out.'
      );

      if (result instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('Ye number Telegram par registered nahi hai. Pehle Telegram app par account banayein.');
      }
    } catch (err) {
      if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        loginState.status = '2fa_required';
        try {
          const pwdInfo = await client.invoke(new Api.account.GetPassword());
          loginState.twoFaHint = pwdInfo?.hint || '';
        } catch (e) {}

        if (!password) {
          const hintErr = new Error('2FA_PASSWORD_REQUIRED');
          hintErr.hint = loginState.twoFaHint;
          throw hintErr;
        }
        result = await client.signInWithPassword(
          { apiId: API_ID, apiHash: API_HASH },
          {
            password: async () => password,
            onError: (e) => { throw e; }
          }
        );
      } else {
        throw err;
      }
    }

    return await finalizeAuth(result?.user || result);
  } catch (err) {
    if (err.message === '2FA_PASSWORD_REQUIRED') {
      throw err;
    }
    const friendly = formatTelegramAuthError(err);
    loginState.error = friendly;
    throw new Error(friendly);
  }
}

// 3. QR Code Login (Bypasses Cloud IP OTP Blocking!)
async function startQrLogin() {
  try {
    isConnected = false;
    try { if (client) await client.disconnect(); } catch (e) {}
    client = await createAndConnectClient('');

    const result = await withTimeout(
      client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: API_ID,
          apiHash: API_HASH,
          exceptIds: []
        })
      ),
      18000,
      'QR generation timed out.'
    );

    if (result instanceof Api.auth.LoginTokenSuccess) {
      return await finalizeAuth(result.authorization?.user);
    }

    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(result.dcId);
      const migrated = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
      if (migrated instanceof Api.auth.LoginTokenSuccess) {
        return await finalizeAuth(migrated.authorization?.user);
      }
      throw new Error('Unexpected QR migration state. Please retry.');
    }

    const tokenBase64 = result.token.toString('base64url');
    const qrUrl = `tg://login?token=${tokenBase64}`;
    const qrImage = await QRCode.toDataURL(qrUrl, {
      width: 240,
      margin: 2,
      color: { dark: '#070b14', light: '#ffffff' }
    });

    loginState.status = 'qr_pending';
    loginState.qrUrl = qrUrl;
    loginState.qrExpires = result.expires;
    loginState.error = null;

    return {
      ok: true,
      status: 'qr_pending',
      qrUrl,
      qrImage,
      expires: result.expires
    };
  } catch (err) {
    const friendly = formatTelegramAuthError(err);
    loginState.error = friendly;
    throw new Error(friendly);
  }
}

async function pollQrLogin() {
  if (isConnected) {
    return {
      ok: true,
      status: 'authenticated',
      isConnected: true,
      phone: loginState.phone,
      session: client?.session?.save() || ''
    };
  }
  if (loginState.status === '2fa_required') {
    return {
      ok: true,
      status: '2fa_required',
      hint: loginState.twoFaHint || ''
    };
  }
  if (!client || !client.connected) {
    return { ok: false, status: 'idle', error: 'QR session not active' };
  }
  if (qrPollInFlight) {
    return { ok: true, status: 'qr_pending', qrUrl: loginState.qrUrl, expires: loginState.qrExpires };
  }

  qrPollInFlight = true;
  try {
    const result = await withTimeout(
      client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: API_ID,
          apiHash: API_HASH,
          exceptIds: []
        })
      ),
      15000,
      'QR poll timed out'
    );

    if (result instanceof Api.auth.LoginTokenSuccess) {
      return await finalizeAuth(result.authorization?.user);
    }

    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(result.dcId);
      const migrated = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
      if (migrated instanceof Api.auth.LoginTokenSuccess) {
        return await finalizeAuth(migrated.authorization?.user);
      }
      throw new Error('QR DC migration did not complete');
    }

    const tokenBase64 = result.token.toString('base64url');
    const qrUrl = `tg://login?token=${tokenBase64}`;
    let qrImage = null;
    if (qrUrl !== loginState.qrUrl) {
      loginState.qrUrl = qrUrl;
      loginState.qrExpires = result.expires;
      qrImage = await QRCode.toDataURL(qrUrl, {
        width: 240,
        margin: 2,
        color: { dark: '#070b14', light: '#ffffff' }
      });
    }

    return {
      ok: true,
      status: 'qr_pending',
      qrUrl,
      qrImage,
      expires: result.expires
    };
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      loginState.status = '2fa_required';
      try {
        const pwdInfo = await client.invoke(new Api.account.GetPassword());
        loginState.twoFaHint = pwdInfo?.hint || '';
      } catch (e) {}
      return {
        ok: true,
        status: '2fa_required',
        hint: loginState.twoFaHint || ''
      };
    }
    const friendly = formatTelegramAuthError(err);
    return { ok: false, status: 'error', error: friendly };
  } finally {
    qrPollInFlight = false;
  }
}

// 4. Direct Session String Login (100% Reliable Bypass)
async function connectWithSession(sessionStr) {
  const cleanSession = String(sessionStr || '').trim();
  if (!cleanSession || cleanSession.length < 30) {
    throw new Error('Valid TG_SESSION string paste karein.');
  }

  try {
    try { if (client) await client.disconnect(); } catch (e) {}
    isConnected = false;
    client = await createAndConnectClient(cleanSession);
    const authorized = await withTimeout(client.isUserAuthorized(), 10000, 'Session verification timed out');
    if (!authorized) {
      try { await client.disconnect(); } catch (e) {}
      client = await createAndConnectClient('');
      throw new Error('Ye TG_SESSION string invalid ya expired hai. Naya session generate karein.');
    }
    return await finalizeAuth(null);
  } catch (err) {
    const friendly = formatTelegramAuthError(err);
    throw new Error(friendly);
  }
}

async function resetAuth() {
  try {
    if (client) {
      try { await client.disconnect(); } catch (e) {}
    }
  } catch (e) {}
  ignoreEnvSession = true;
  saveSession('');
  isConnected = false;
  loginState = {
    status: 'idle',
    phone: '',
    phoneCodeHash: '',
    codeDeliveryType: '',
    nextType: '',
    timeout: 60,
    qrUrl: '',
    qrExpires: 0,
    twoFaHint: '',
    error: null
  };
  try {
    client = await createAndConnectClient('');
  } catch (e) {}
  return { ok: true, message: 'Telegram session reset successfully.' };
}

function getAuthStatus() {
  let sessionStr = '';
  try {
    if (isConnected && client && client.session) {
      sessionStr = client.session.save() || '';
    }
  } catch (e) {}

  return {
    isConnected,
    status: loginState.status,
    phone: loginState.phone
      ? (loginState.phone.startsWith('@')
          ? loginState.phone
          : loginState.phone.slice(-4).padStart(loginState.phone.length, '*'))
      : '',
    twoFaHint: loginState.twoFaHint || '',
    error: loginState.error,
    sessionStr: sessionStr
  };
}

/**
 * Intelligent Query Generator for prefix/suffix patterns
 * 
 * Case 1: 'DmplayA' -> user wants accounts starting with/containing 'dmplay' + 'a...'
 *   Generates: ['DmplayA', 'Dmplay_A', 'Dmplay A', 'dmplay a']
 * 
 * Case 2: 'Admplay' -> user wants accounts starting with 'A' and containing 'dmplay' (like AjuDmplay, ALLI_DmPlay)
 *   Generates: ['Admplay', 'A Dmplay', 'A_Dmplay', 'Aju Dmplay']
 * 
 * Case 3: Standard single words ('agent', 'teacher') -> expands to related terms
 */
function generateKeywordVariants(query) {
  const q = query.trim();
  const qLower = q.toLowerCase();
  const variants = [q];

  // Pattern A: Root + Letter/Suffix (e.g. 'dmplaya', 'dmplayj', 'dmwinb')
  const rootSuffixMatch = qLower.match(/^(dmplay|dmwin|yaarwin|dmfirst|tiranga|6eclub|91club)([a-z0-9_]+)$/i);
  if (rootSuffixMatch) {
    const root = rootSuffixMatch[1];
    const suffix = rootSuffixMatch[2];
    variants.push(
      `${root}${suffix}`,
      `${root}_${suffix}`,
      `${root} ${suffix}`,
      `${suffix}_${root}`,
      `${suffix} ${root}`
    );
    return [...new Set(variants)];
  }

  // Pattern B: Prefix Letter + Root (e.g. 'admplay', 'tdmplay', 'jdmplay')
  const prefixRootMatch = qLower.match(/^([a-z0-9_]+)(dmplay|dmwin|yaarwin|dmfirst|tiranga|6eclub|91club)$/i);
  if (prefixRootMatch) {
    const prefix = prefixRootMatch[1];
    const root = prefixRootMatch[2];
    variants.push(
      `${prefix}${root}`,
      `${prefix} ${root}`,
      `${prefix}_${root}`,
      `${root}_${prefix}`,
      `${root} ${prefix}`
    );
    return [...new Set(variants)];
  }

  // Pattern C: General keywords
  if (qLower === 'agent') {
    variants.push('agents', 'agent recruiter', 'agent team', 'dmwin agent', 'yaarwin agent', 'vip agent', 'super agent');
  } else if (qLower === 'teacher') {
    variants.push('teachers', 'mentor', 'teacher prediction', 'dmwin teacher', 'vip teacher');
  } else if (qLower === 'prediction') {
    variants.push('vip prediction', 'prediction channel', 'wingo prediction', 'lottery prediction', 'signals');
  }

  return [...new Set(variants)].slice(0, 5);
}

/**
 * Precision Relevance Filter
 * Checks if a profile truly belongs to the user's intended search.
 * Filters out completely unrelated agents/channels that Telegram randomly spits out.
 */
function isProfileRelevant(profile, originalQuery) {
  const qNorm = originalQuery.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!qNorm) return true;

  const usernameNorm = (profile.username || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const nameNorm = (profile.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const bioNorm = (profile.bio || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // 1. Direct substring match in username, name, or bio
  if (usernameNorm.includes(qNorm) || nameNorm.includes(qNorm) || bioNorm.includes(qNorm)) {
    return true;
  }

  // 2. Check prefix letter + root pattern (e.g. q = 'admplay', username = 'ajudmplay' or 'allidmplay')
  const prefixRootMatch = qNorm.match(/^([a-z0-9])(dmplay|dmwin|yaarwin|tiranga|6eclub|91club)$/);
  if (prefixRootMatch) {
    const prefix = prefixRootMatch[1];
    const root = prefixRootMatch[2];
    // Must start with prefix AND contain root
    if (usernameNorm.startsWith(prefix) && usernameNorm.includes(root)) return true;
    if (nameNorm.startsWith(prefix) && nameNorm.includes(root)) return true;
    if (usernameNorm.includes(root) && usernameNorm.includes(prefix)) return true;
  }

  // 3. Check root + suffix pattern (e.g. q = 'dmplaya', username = 'dmplayaru' or 'dmplayalina')
  const rootSuffixMatch = qNorm.match(/^(dmplay|dmwin|yaarwin|tiranga|6eclub|91club)([a-z0-9])$/);
  if (rootSuffixMatch) {
    const root = rootSuffixMatch[1];
    const suffix = rootSuffixMatch[2];
    if (usernameNorm.includes(root + suffix) || nameNorm.includes(root + suffix) || bioNorm.includes(root + suffix)) {
      return true;
    }
    if (usernameNorm.startsWith(suffix) && usernameNorm.includes(root)) return true;
  }

  // 4. If query is a general keyword ('agent', 'teacher', etc.), check if word is in bio or name
  if (['agent', 'teacher', 'prediction', 'signals', 'salary'].includes(qNorm)) {
    const rawBio = (profile.bio || '').toLowerCase();
    const rawName = (profile.name || '').toLowerCase();
    return rawBio.includes(qNorm) || rawName.includes(qNorm) || usernameNorm.includes(qNorm);
  }

  return false;
}

// Search Telegram with query expansion + relevance filtering
async function searchTelegram(query, limit = 50) {
  if (!client || !isConnected) {
    throw new Error('Telegram client is not authorized. Please connect with your Telegram account first.');
  }
  if (!client.connected) {
    await withTimeout(client.connect(), 15000, 'Telegram reconnect timed out');
  }

  const leadsMap = new Map();
  const variants = generateKeywordVariants(query);

  for (const variant of variants) {
    try {
      const result = await client.invoke(
        new Api.contacts.Search({
          q: variant,
          limit: Math.min(limit, 100)
        })
      );

      // Process Users
      if (result.users && result.users.length) {
        for (const u of result.users) {
          if (u.deleted) continue;
          const key = u.username ? u.username.toLowerCase() : `id_${u.id}`;
          if (leadsMap.has(key)) continue;

          const username = u.username || '';
          const firstName = u.firstName || '';
          const lastName = u.lastName || '';
          const fullName = [firstName, lastName].filter(Boolean).join(' ') || username || `User_${u.id}`;

          let bio = '';
          try {
            const fullUser = await client.invoke(new Api.users.GetFullUser({ id: u.id }));
            bio = fullUser?.fullUser?.about || fullUser?.about || '';
          } catch (e) {
            // Bio fallback
          }

          const candidate = {
            id: `tg_user_${u.id}`,
            username: username || `id_${u.id}`,
            name: fullName,
            avatar: username ? `https://t.me/i/userpic/320/${username}.jpg` : 'assets/default_avatar.svg',
            bio: bio,
            extra: `@${username || u.id}`,
            type: u.bot ? 'BOT' : 'USER',
            url: username ? `https://t.me/${username}` : `tg://user?id=${u.id}`,
            fetchedAt: new Date().toISOString()
          };

          // Apply precision relevance check
          if (isProfileRelevant(candidate, query)) {
            leadsMap.set(key, candidate);
          }
        }
      }

      // Process Chats / Channels
      if (result.chats && result.chats.length) {
        for (const c of result.chats) {
          const key = c.username ? c.username.toLowerCase() : `chat_${c.id}`;
          if (leadsMap.has(key)) continue;

          const username = c.username || '';
          const title = c.title || username || `Chat_${c.id}`;
          let type = 'GROUP';
          if (c.broadcast) type = 'CHANNEL';

          let bio = '';
          try {
            if (c.broadcast || c.megagroup) {
              const fullChannel = await client.invoke(new Api.channels.GetFullChannel({ channel: c.id }));
              bio = fullChannel?.fullChat?.about || fullChannel?.about || '';
            }
          } catch (e) {
            // Bio fallback
          }

          const candidate = {
            id: `tg_chat_${c.id}`,
            username: username || `chat_${c.id}`,
            name: title,
            avatar: username ? `https://t.me/i/userpic/320/${username}.jpg` : 'assets/default_avatar.svg',
            bio: bio,
            extra: `${c.participantsCount ? c.participantsCount + ' members' : (username ? '@' + username : '')}`,
            type,
            url: username ? `https://t.me/${username}` : '',
            fetchedAt: new Date().toISOString()
          };

          // Apply precision relevance check
          if (isProfileRelevant(candidate, query)) {
            leadsMap.set(key, candidate);
          }
        }
      }
    } catch (err) {
      console.warn(`Query variant "${variant}" notice:`, err.message);
    }
  }

  return Array.from(leadsMap.values());
}

module.exports = {
  initClient,
  sendAuthCode,
  resendAuthCode,
  verifyAuthCode,
  startQrLogin,
  pollQrLogin,
  connectWithSession,
  resetAuth,
  getAuthStatus,
  searchTelegram,
  API_ID,
  API_HASH
};
