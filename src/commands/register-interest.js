// COMMAND_PERMISSION_FALLBACK: auth_level >= 9
// Posts and pins the CO register-interest panel in the channel it is run in.
//
// A command rather than a hardcoded channel id on purpose: the panel goes
// wherever it is invoked, so there is nothing to update when channels move and
// nothing to go stale during the redesign.
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { canUseCommand } from '../utils/permissions.js';
import registerInterest from '../services/coRegisterInterest.js';

export const data = new SlashCommandBuilder()
    .setName('register-interest')
    .setDescription('Post and pin the CO register interest panel in this channel')
    .addSubcommand(s => s.setName('post').setDescription('Post and pin the panel here'))
    .addSubcommand(s => s.setName('count').setDescription('How many people have registered'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

export async function execute(interaction) {
    // canUseCommand is (commandName, interaction) and returns { allowed, reason }.
    const perm = await canUseCommand('register-interest', interaction);
    if (!perm.allowed) {
        return interaction.reply({ content: perm.reason, ephemeral: true });
    }
    const sub = interaction.options.getSubcommand();

    if (sub === 'count') {
        const n = registerInterest.registeredCount();
        await interaction.reply({
            content: n === 1 ? '1 person has registered interest.' : `${n} people have registered interest.`,
            ephemeral: true,
        });
        return;
    }

    await interaction.deferReply({ ephemeral: true });

    const panel = registerInterest.buildPanel();
    let msg;
    try {
        msg = await interaction.channel.send(panel);
    } catch (e) {
        await interaction.editReply(`Could not post the panel here: ${e.message}`);
        return;
    }

    // Pinning is a separate permission from sending, so it can fail on its own.
    // Report that honestly rather than claiming the panel is pinned when it is
    // sitting unpinned in the channel.
    let pinned = true;
    try { await msg.pin(); } catch { pinned = false; }

    const notes = [];
    notes.push(pinned ? 'Panel posted and pinned.' : 'Panel posted. It could not be pinned, check Manage messages.');
    if (registerInterest.bannerMissing()) {
        notes.push(`No banner attached. Drop the image at assets/co-register-embed-banner.png and run this again to replace it.`);
    }
    if (!process.env.CO_REGISTER_WEBHOOK_URL && !process.env.CO_REGISTER_LOG_CHANNEL_ID) {
        notes.push('Entries will post in this channel. Set CO_REGISTER_WEBHOOK_URL to send them where the website form posts instead.');
    }
    await interaction.editReply(notes.join('\n'));
}

export default { data, execute };
