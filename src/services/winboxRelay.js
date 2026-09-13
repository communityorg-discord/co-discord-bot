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
const RELAY_INBOUND = process.env.WINBOX_RELAY_INBOUND_URL || 'http://127.0.0.1:7692/relay/winbox/inbound';

// CO_INTEGRATION_KEY is the shared estate key. Read it from the central store
// rather than duplicating it into this bot's .env, where a copy would drift.
function integrationKey() {
  if (process.env.CO_INTEGRATION_KEY) return process.env.CO_INTEGRATION_KEY.trim();
  try {
    const m = readFileSync('/home/vpcommunityorganisation/.config/co/secrets.env', 'utf8')
      .match(/^CO_INTEGRATION_KEY=(.*)$/m);
    return m ? m[1].replace(/^["']|["']$/g, '').trim() : '';
  } catch { return ''; }
}
const KEY = integrationKey();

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
  if (!KEY) { console.warn('[winbox-relay] CO_INTEGRATION_KEY not found; listener NOT armed'); return; }
  client.on('messageCreate', async (message) => {
    try {
      if (message.author?.bot) return;
      if (message.guildId != null) return;            // DMs only
      if (message.author?.id !== HAYDEN_ID) return;   // bound to Hayden, nobody else
      const body = {
        discordId: message.author.id,
        messageId: message.id,
        text: String(message.content ?? ''),
        at: new Date(message.createdTimestamp || Date.now()).toISOString(),
      };
      let data;
      try {
        const res = await fetch(RELAY_INBOUND, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CO-Integration-Key': KEY },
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
    } catch (e) {
      console.error('[winbox-relay] listener error:', e?.message);
    }
  });
  console.log('[winbox-relay] listening (Hayden → CO Windows chat)');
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
