import pool from './db.js'

async function saveEmail({ gmail_id, sender, domain, subject, body, category, received_at }) {
  const query = `
    INSERT INTO emails (gmail_id, sender, domain, subject, body, category, received_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (gmail_id) DO NOTHING
  `
  const values = [gmail_id, sender, domain, subject, body, category, received_at]
  await pool.query(query, values)
}
async function updateEmailAnalysis({ gmail_id, category, summary }) {
  const query = `
    UPDATE emails
    SET category = $1, summary = $2
    WHERE gmail_id = $3
  `
  await pool.query(query, [category, summary, gmail_id])
}

export { saveEmail, updateEmailAnalysis }
