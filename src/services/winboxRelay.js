// Winbox relay — the person-facing half.
//
// Lets Hayden (staff, the Windows manager) message the CO Windows chat by DMing
// this bot, and get its replies back as DMs, without a Claude session of his own.
// The box half is usgrp-secure-net's `usgrp-winbox-relay.service` on
// 127.0.0.1:7692; the full contract lives at usgrp-secure-net/relay/CONTRACT.md
// and if a field, status or sentence changes, that file changes in the same
// commit.
//
// HARD-BOUND TO ONE DISCORD ID. This bot forwards ONLY that id's DMs to the
// relay — defence in depth, because the relay refuses everyone else too — and
// the reply door only ever DMs that id, never a channel. The id is a constant
// here, never read from a request body.
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';

const HAYDEN_ID = '1013486189891817563';
const RELAY_BASE = process.env.WINBOX_RELAY_BASE_URL || 'http://127.0.0.1:7692';
const RELAY_INBOUND = `${RELAY_BASE}/relay/winbox/inbound`;

// Only the kinds the relay accepts, mapped to the exact Content-Type it checks
// the bytes against. Anything else (videos, docx, html, …) is counted skipped.
const TYPE_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', pdf: 'application/pdf',
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', json: 'application/json',
};
const MAX_FILES = 6;
const MAX_BYTES = 12 * 1024 * 1024;

// Keys are read from the central store rather than duplicated into this bot's
// .env, where a copy would drift.
//
// TWO KEYS, ONE PER DIRECTION (CO-280).
//   RELAY_KEY  what this bot SENDS to the relay: its own key on the CO key
//              register, source "usgrp-discord-bot". The shared estate key is
//              being retired and rotated, and the relay door only goes on
//              taking it while it carries an exemption made for this bot.
//              No fallback to the shared key: if the bot's own key is missing,
//              the listener does not arm and says so, rather than quietly
//              sending a key the relay is about to stop taking.
//   KEY        what this bot ACCEPTS on its reply door (the relay calling
//              back): still the shared key, because that is what the relay
//              sends today (usgrp-secure-net/relay/relayCore.mjs).
const SECRETS = '/home/vpcommunityorganisation/.config/co/secrets.env';
const RELAY_SOURCE = 'usgrp-discord-bot';
function storeValue(name) {
  if (process.env[name]) return process.env[name].trim();
  try {
    const m = readFileSync(SECRETS, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'));
    return m ? m[1].replace(/^["']|["']$/g, '').trim() : '';
  } catch { return ''; }
}
const KEY = storeValue('CO_INTEGRATION_KEY');
const RELAY_KEY = storeValue('CO_PORTAL_KEY_USGRP_DISCORD_BOT');
const relayHeaders = (contentType) => ({
  'Content-Type': contentType,
  'X-CO-Integration-Key': RELAY_KEY,
  'X-CO-Source': RELAY_SOURCE,
});

function keyOk(header) {
  if (!KEY) return false;
  const a = Buffer.from(String(header || ''));
  const b = Buffer.from(KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function dmText(user, text) {
  // forceDmEmbed patches DMChannel.send to wrap this in an embed (org rule);
  // the words still go through. Cap as a guard — the relay already splits.
  try { await user.send(String(text).slice(0, 1900)); return true; }
  catch (e) { console.warn('[winbox-relay] DM failed:', e?.message); return false; }
}

// ── Person → relay: forward Hayden's DMs, relay the answer word for word ──────
export function setupWinboxRelay(client) {
  if (!RELAY_KEY) { console.warn('[winbox-relay] CO_PORTAL_KEY_USGRP_DISCORD_BOT not found; listener NOT armed'); return; }
  client.on('messageCreate', async (message) => {
    try {
      if (message.author?.bot) return;
      if (message.guildId != null) return;            // DMs only
      if (message.author?.id !== HAYDEN_ID) return;   // bound to Hayden, nobody else

      // Classify attachments: the first MAX_FILES supported, in-cap files will be
      // uploaded; everything else (videos, unsupported kinds, over-cap, past the
      // sixth) is counted skipped so the relay can say so.
      const atts = [...(message.attachments?.values?.() || [])];
      const willUpload = [];
      let skipped = 0;
      for (const a of atts) {
        const ext = String(a.name || '').split('.').pop()?.toLowerCase() || '';
        const ct = TYPE_BY_EXT[ext];
        if (ct && a.size <= MAX_BYTES && willUpload.length < MAX_FILES) willUpload.push({ a, ct });
        else skipped++;
      }

      const body = {
        discordId: message.author.id,
        messageId: message.id,
        text: String(message.content ?? ''),
        at: new Date(message.createdTimestamp || Date.now()).toISOString(),
      };
      // Keep a text-only DM the bare four-field shape it always was.
      if (atts.length) { body.attachments = willUpload.length; body.skipped = skipped; }

      let res, data;
      try {
        res = await fetch(RELAY_INBOUND, {
          method: 'POST',
          headers: relayHeaders('application/json'),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        data = await res.json().catch(() => ({}));
      } catch {
        await dmText(message.author, 'The Windows chat could not be reached right now. Try again in a moment.');
        return;
      }
      // Contract part 2: DM `dm` word for word when it is a string; nothing when null.
      if (typeof data?.dm === 'string' && data.dm.length) await dmText(message.author, data.dm);

      // Only after a 202 do the announced files upload, one raw-bytes POST each.
      if (res.status === 202 && willUpload.length) {
        for (let i = 0; i < willUpload.length; i++) {
          const { a, ct } = willUpload[i];
          try {
            const bytes = await (await fetch(a.url, { signal: AbortSignal.timeout(30000) })).arrayBuffer();
            await fetch(`${RELAY_BASE}/relay/winbox/attachment/${message.id}/${i + 1}`, {
              method: 'POST',
              headers: relayHeaders(ct),
              body: Buffer.from(bytes),
              signal: AbortSignal.timeout(30000),
            });
          } catch (e) {
            // A file that fails to fetch or upload simply does not arrive; the relay
            // tells the chat "n of m arrived" after its window. Nothing to re-DM.
            console.warn(`[winbox-relay] attachment ${i + 1} upload failed:`, e?.message);
          }
        }
      }
    } catch (e) {
      console.error('[winbox-relay] listener error:', e?.message);
    }
  });
  console.log('[winbox-relay] listening (Hayden → CO Windows chat, with files)');
}

// ── Relay → person: the reply door the relay calls (contract part 3) ─────────
// Mounted on the bot's webhook server (127.0.0.1:3017) by startWebhookServer.
// The relay always sends its constant as discordId; we refuse any other, and we
// send only ever to that constant, and only ever a direct message.
export function mountWinboxRelayReplyDoor(webhookApp, client) {
  webhookApp.post('/internal/winbox-relay/dm', async (req, res) => {
    if (!keyOk(req.headers['x-co-integration-key'])) {
      return res.status(401).json({ ok: false, error: 'unauthorised' });
    }
    const discordId = String(req.body?.discordId ?? '');
    const text = String(req.body?.text ?? '');
    if (discordId !== HAYDEN_ID) {
      return res.status(403).json({ ok: false, error: 'recipient_not_permitted' });
    }
    if (!text) return res.status(400).json({ ok: false, error: 'text_required' });
    try {
      const user = await client.users.fetch(HAYDEN_ID);   // a user, never a channel
      await user.send(text.slice(0, 1900));
      return res.json({ ok: true });
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'dm_failed', message: String(e?.message || '') });
    }
  });
}
