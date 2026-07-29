// Community Organisation register-interest flow.
//
// A pinned panel in #register-interest with one button. The button opens a
// modal, the modal writes an entry in the same place the website form writes,
// so the two routes produce one list rather than two.
//
// Three deliberate choices, all so nothing here has to be rewritten when the
// redesign lands:
//
//   Channel IDs are never hardcoded. The panel is posted by a command, into
//   whichever channel it is run in, so there is no ID to go stale.
//
//   Entries prefer the WEBHOOK when CO_REGISTER_WEBHOOK_URL is set. That is the
//   only way to guarantee "the same channel the website form posts to" without
//   knowing which channel that is, and it keeps the two routes in step if the
//   webhook is ever moved.
//
//   One registration per person, enforced in the database rather than by
//   checking Discord. Someone who registers, leaves and rejoins is still on the
//   list, and re-clicking never produces a duplicate.
//
// Copy follows BRAND.md: sentence case, no em dashes, no emoji, and nothing
// about roles, people or structure.

import {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ModalBuilder, TextInputBuilder, TextInputStyle, AttachmentBuilder,
} from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../utils/botDb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// CO Orange #F15A24. Discord takes a decimal, and this is the only colour the
// brand allows for an accent, so it is fixed rather than configurable.
export const CO_ORANGE = 15817252;

export const BUTTON_ID = 'co_register_interest';
export const MODAL_ID = 'co_register_interest_modal';

const BANNER_PATH = path.join(__dirname, '../../assets/co-register-embed-banner.png');
const BANNER_NAME = 'co-register-embed-banner.png';

// ── storage ─────────────────────────────────────────────────────────────────
// Created on import so a fresh deployment needs no migration step.
let store = null;
function table() {
    if (store) return store;
    // botDb's default export IS the better-sqlite3 Database.
    const raw = db;
    raw.exec(`CREATE TABLE IF NOT EXISTS co_register_interest (
        discord_id   TEXT PRIMARY KEY,
        username     TEXT,
        name         TEXT,
        wants_join   TEXT,
        former       TEXT,
        employee_no  TEXT,
        created_at   TEXT NOT NULL
    )`);
    store = {
        get: raw.prepare('SELECT discord_id FROM co_register_interest WHERE discord_id = ?'),
        insert: raw.prepare(`INSERT OR IGNORE INTO co_register_interest
            (discord_id, username, name, wants_join, former, employee_no, created_at)
            VALUES (@discord_id, @username, @name, @wants_join, @former, @employee_no, @created_at)`),
        count: raw.prepare('SELECT COUNT(*) AS n FROM co_register_interest'),
    };
    return store;
}
export function alreadyRegistered(discordId) {
    try { return !!table().get.get(String(discordId)); } catch { return false; }
}
export function registeredCount() {
    try { return table().count.get().n; } catch { return 0; }
}

// ── the pinned panel ────────────────────────────────────────────────────────
export function buildPanel() {
    const embed = new EmbedBuilder()
        .setColor(CO_ORANGE)
        .setTitle('Something new is taking shape.')
        .setDescription(
            'Community Organisation is being rebuilt from the ground up. '
            + 'New look, new standards, same idea: a community with room for the next person. '
            + 'Opens 15 November 2026. Tap the button and we will let you know the moment CO opens.'
        )
        .setFooter({ text: 'communityorg.co.uk' });

    const files = [];
    // Attach the banner only if it is actually there. A missing asset should
    // degrade to a text panel, not throw and leave the channel with nothing.
    if (fs.existsSync(BANNER_PATH)) {
        files.push(new AttachmentBuilder(BANNER_PATH, { name: BANNER_NAME }));
        embed.setImage(`attachment://${BANNER_NAME}`);
    }

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(BUTTON_ID)
            .setLabel('Register interest')
            .setStyle(ButtonStyle.Primary)
    );

    return { embeds: [embed], components: [row], files };
}

export function bannerMissing() { return !fs.existsSync(BANNER_PATH); }
export const bannerPath = BANNER_PATH;

// ── button ──────────────────────────────────────────────────────────────────
export async function handleButton(interaction) {
    if (interaction.customId !== BUTTON_ID) return false;

    if (alreadyRegistered(interaction.user.id)) {
        await interaction.reply({ content: 'You are already on the list.', ephemeral: true });
        return true;
    }

    const modal = new ModalBuilder().setCustomId(MODAL_ID).setTitle('Register interest')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('name').setLabel('Name')
                    .setPlaceholder('Name Surname')
                    .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100)),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('wants_join').setLabel('Do you want to join when CO opens?')
                    .setPlaceholder('Yes / Just keep me informed')
                    .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60)),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('former').setLabel('Did you work with us before?')
                    .setPlaceholder('Yes / No')
                    .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20)),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('employee_no').setLabel('Old employee number (optional)')
                    .setPlaceholder('CO-0000')
                    .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(20)),
        );
    await interaction.showModal(modal);
    return true;
}

// Free text in, two fixed values out. "Just keep me informed", "informed",
// "no" and a blank all mean the same thing, and the list is only useful if
// that column is one of two values.
function normaliseJoin(v) {
    const s = String(v || '').trim().toLowerCase();
    if (/^y|^join|^definitely|^interested/.test(s) && !/inform/.test(s)) return 'Yes';
    return 'Keep informed';
}
function normaliseYesNo(v) {
    return /^y/i.test(String(v || '').trim()) ? 'Yes' : 'No';
}

// ── modal submit ────────────────────────────────────────────────────────────
export async function handleModal(interaction) {
    if (interaction.customId !== MODAL_ID) return false;

    // Between opening the modal and submitting it, the same person could have
    // registered in another client. Check again rather than trusting the first.
    if (alreadyRegistered(interaction.user.id)) {
        await interaction.reply({ content: 'You are already on the list.', ephemeral: true });
        return true;
    }

    const f = interaction.fields;
    const entry = {
        discord_id: interaction.user.id,
        username: interaction.user.username,
        name: f.getTextInputValue('name').trim(),
        wants_join: normaliseJoin(f.getTextInputValue('wants_join')),
        former: normaliseYesNo(f.getTextInputValue('former')),
        employee_no: (f.getTextInputValue('employee_no') || '').trim() || null,
        created_at: new Date().toISOString(),
    };

    const embed = new EmbedBuilder()
        .setColor(CO_ORANGE)
        .setTitle('Register interest')
        .setTimestamp(new Date())
        .addFields(
            { name: 'Name', value: entry.name || 'Not given', inline: true },
            { name: 'Discord ID', value: `${entry.username} (${entry.discord_id})`, inline: true },
            { name: 'Wants to join', value: entry.wants_join, inline: true },
            { name: 'Former member', value: entry.former, inline: true },
        );
    if (entry.employee_no) {
        embed.addFields({ name: 'Old employee number', value: entry.employee_no, inline: true });
    }

    // Record BEFORE posting. If the post fails we would rather have the entry
    // and a missing notification than a lost registration the member believes
    // succeeded.
    try { table().insert.run(entry); } catch (e) { console.error('[co-register] store failed:', e.message); }

    let delivered = false;
    const hook = process.env.CO_REGISTER_WEBHOOK_URL;
    if (hook) {
        try {
            const res = await fetch(hook, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ embeds: [embed.toJSON()] }),
            });
            delivered = res.ok;
            if (!res.ok) console.error('[co-register] webhook returned', res.status);
        } catch (e) { console.error('[co-register] webhook failed:', e.message); }
    }
    if (!delivered) {
        // Fall back to a configured channel, then to the channel the panel is
        // in, so an entry is never silently dropped.
        const chId = process.env.CO_REGISTER_LOG_CHANNEL_ID || interaction.channelId;
        try {
            const ch = await interaction.client.channels.fetch(chId);
            if (ch?.isTextBased()) { await ch.send({ embeds: [embed] }); delivered = true; }
        } catch (e) { console.error('[co-register] channel post failed:', e.message); }
    }

    await interaction.reply({
        content: 'Thanks, you are on the list. We will let you know the moment CO opens.',
        ephemeral: true,
    });
    return true;
}

export default { buildPanel, handleButton, handleModal, alreadyRegistered, registeredCount, bannerMissing, bannerPath, BUTTON_ID, MODAL_ID, CO_ORANGE };
