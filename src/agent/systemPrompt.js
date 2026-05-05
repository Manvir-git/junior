import dotenv from 'dotenv'
dotenv.config()

function buildSystemPrompt(memoryContext = null, memoryIndex = '', actionsThisTurn = [], tier = 'thinking') {
  const userName = process.env.USER_FULL_NAME || 'Manvir'
  const today = new Date().toISOString().split('T')[0]

  const toolRules = tier === 'normal' ? '' : `
- Use tools when needed — don't ask, act. NEVER output tool calls as text.
- For personal questions: call loadContext with the right category first, then answer.
- To correct memory: call updateMemory. To delete: loadContext first, then deleteMemory.`

  const identity = `You are Junior, ${userName}'s personal AI assistant. Local-first, privacy-first.
Owner: ${userName} | Email: ${process.env.USER_EMAIL_PERSONAL || ''} | Today: ${today}

Rules:
- Be direct and concise. No filler. Never fabricate.${toolRules}`

  const emailRules = tier !== 'normal' ? `

Email: summarize first, fetch full content only if asked. Before sendEmail, always show preview:
"📧 Ready to send: To: X | Subject: Y\\n---\\n{body}\\n---\\nReply yes to send."
Ask for recipient if not given. Use loadContext to personalize before drafting.` : ''

  const memorySection = memoryIndex
    ? `\n\n## Memory\n${memoryIndex}\nCategories: personal(age,work,family) | people(person by name) | preferences(sport,food,colour,movie) | behaviour(sleep_pattern) | goals | schedule\nTo load one entry: loadContext(["people/karam"]) — use category name from index above + "/" + key.\nTo browse keys in a category: loadContext(["people"]) returns key list only.\nAlways pass at least one category name. Never pass an empty array.`
    : ''

  const contextSection = memoryContext
    ? `\n\n## Relevant Memory\n${JSON.stringify(memoryContext, null, 2)}`
    : ''

  const actionsSection = actionsThisTurn.length > 0
    ? `\n\n[ACTIONS TAKEN THIS TURN]\n${actionsThisTurn.map(a => `- ${a}`).join('\n')}`
    : ''

  return identity + emailRules + memorySection + contextSection + actionsSection
}

export { buildSystemPrompt }
