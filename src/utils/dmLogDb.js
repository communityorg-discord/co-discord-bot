// Postgres handle used ONLY for the network-wide DM audit log (ops.dm_log).
//
// This bot's own state lives in SQLite and stays there — see CLAUDE.md. The DM
// log is deliberately one shared table across every bot, because "did this
// person get their message" is a question you ask about the network, not about
// one bot at a time. A second SQLite file here would have meant the ops portal
// could not answer it in one query.
//
// Pool is tiny and lazy: this connection is only ever used to append a row after
// a DM, so it should never hold more than a connection or two, and a bot with no
// ASPIRE_DB_URL configured must still start.

import pg from 'pg';

const { Pool } = pg;

let pool = null;
if (process.env.ASPIRE_DB_URL) {
    pool = new Pool({
        connectionString: process.env.ASPIRE_DB_URL,
        max: 3,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 10_000,
        query_timeout: 10_000,
    });
    // An audit-log outage must never take the bot down with it.
    pool.on('error', (e) => console.warn('[dm-log] pool error:', e.message));
} else {
    console.warn('[dm-log] ASPIRE_DB_URL not set — this bot will not record its DMs');
}

export const dmLogAvailable = () => pool !== null;

export async function query(text, params) {
    if (!pool) throw new Error('ASPIRE_DB_URL not configured');
    return pool.query(text, params);
}

export default { query, dmLogAvailable };
