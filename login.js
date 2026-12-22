/**
 * Standalone Local Telegram Session Generator
 * Run this on your local PC (`node login.js`) if Render's cloud IP blocks OTP.
 * Copy the generated TG_SESSION string into Render Environment Variables or the Render Web UI.
 */
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const input = require('input');
const fs = require('node:fs');
const path = require('node:path');

const API_ID = Number(process.env.TG_API_ID) || 35214728;
const API_HASH = (process.env.TG_API_HASH || '1c6cabbf505e62c4c0bdb1ca1f199213').trim();
const SESSION_FILE = path.join(__dirname, 'data', 'tg_session.txt');

async function main() {
  console.log('\n=========================================');
  console.log('  TG LEAD INTEL - LOCAL SESSION GENERATOR');
  console.log('=========================================\n');

  const client = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
    connectionRetries: 5,
    useWSS: true,
    deviceModel: 'Desktop',
    systemVersion: 'Windows 10',
    appVersion: '4.16.3 x64'
  });

  await client.start({
    phoneNumber: async () => {
      let phone = (await input.text('Enter phone number (e.g. +919876543210): ')).trim();
      if (!phone.startsWith('+')) {
        phone = phone.length === 10 ? `+91${phone}` : `+${phone}`;
      }
      return phone;
    },
    password: async () => await input.password('Enter 2FA password (press Enter if none): '),
    phoneCode: async () => await input.text('Enter OTP code received in Telegram App: '),
    onError: (err) => console.error('Auth error:', err.message)
  });

  const sessionStr = client.session.save();
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, sessionStr, 'utf8');

  console.log('\n=========================================');
  console.log('SUCCESS! Copy this TG_SESSION for Render:');
  console.log('-----------------------------------------');
  console.log(sessionStr);
  console.log('-----------------------------------------');
  console.log('1) Paste it in the "Paste TG_SESSION" tab on your Render website, OR');
  console.log('2) Add it in Render Dashboard -> Environment -> TG_SESSION');
  console.log('=========================================\n');

  await client.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
