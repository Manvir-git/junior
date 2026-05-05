export const tools = [
  {
    type: 'function',
    function: {
      name: 'searchEmails',
      description: 'Search Gmail inbox for emails matching a query string',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Gmail search query (e.g. "from:amazon subject:order")' },
          maxResults: { type: 'number', description: 'Maximum number of results to return (default 5)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sendEmail',
      description: 'Draft an email for user confirmation. Always call this to show a preview — never send directly. For replies, include threadId from fetchEmail or getLatestEmails. For attachments, include the absolute file path.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address' },
          subject: { type: 'string', description: 'Email subject line. For replies prefix with "Re: "' },
          body: { type: 'string', description: 'Email body text' },
          threadId: { type: 'string', description: 'Gmail thread ID for replies — keeps email in the same thread' },
          replyToId: { type: 'string', description: 'Message-ID header value of the email being replied to' },
          attachmentPath: { type: 'string', description: 'Absolute file path to attach e.g. /Users/manvir/resume.pdf' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'summarizeEmails',
      description: "Fetch and list today's (or a specific date's) unread emails",
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Date to summarize in YYYY-MM-DD format (defaults to today)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetchEmail',
      description: 'Fetch full content of a specific email by message ID',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'Gmail message ID' },
        },
        required: ['messageId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getLatestEmails',
      description: 'Fetch the most recent email(s) from inbox. Use this when user says "last email", "latest email", "most recent email", or "reply to the last email from X".',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'Number of latest emails to fetch (default 1)' },
          from: { type: 'string', description: 'Filter by sender name or email address e.g. "karam" or "karam@gmail.com"' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createReminder',
      description: 'Create a reminder in Apple Reminders',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What to be reminded about' },
          date: { type: 'string', description: 'Date in YYYY-MM-DD format' },
          time: { type: 'string', description: 'Time in HH:MM format (24h)' },
        },
        required: ['title', 'date', 'time'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'readFile',
      description: 'Read a file from disk — supports PDF, DOCX, XLSX, and plain text',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute or relative file path' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'writeFile',
      description: 'Write text content to a file on disk',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute or relative file path' },
          content: { type: 'string', description: 'Text content to write' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'loadContext',
      description: 'Load memory. Use slash syntax for a single entry (most efficient): ["people/karam"] returns only karam. ["people"] with no query returns key names only (browse). ["people"] with query filters by relevance. Always call this before answering personal questions.',
      parameters: {
        type: 'object',
        properties: {
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Categories or slash-paths e.g. ["people/karam"] or ["people"] or ["personal/work"]',
          },
          query: {
            type: 'string',
            description: 'Topic being looked up — filters results. Omit when using slash syntax.',
          },
        },
        required: ['categories'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateMemory',
      description: 'Update an existing field in memory. Use when the user explicitly asks to correct or change stored information. Do not use for new information — that is handled automatically.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Memory category: people, personal, preferences, goals, schedule, behaviour',
          },
          key: {
            type: 'string',
            description: "Subject key in lowercase e.g. karam, family, hobbies. For 'personal' category, key = the topic (e.g. 'age', 'education', 'family', 'health') — NOT the person's name. For 'people' category, key = person's name in lowercase.",
          },
          field: {
            type: 'string',
            description: 'Field name to update e.g. works_at, location, relation',
          },
          value: {
            type: 'string',
            description: 'New value to store',
          },
        },
        required: ['category', 'key', 'field', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'findFile',
      description: 'Search for a file on this Mac by name or description using Spotlight. Returns up to 5 matching file paths. Use when the user asks to attach "my resume", "cover letter", etc. Show the list to the user and ask which one to attach.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'File name or keyword to search for e.g. "resume", "cover letter", "CV"' },
        },
        required: ['description'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'deleteMemory',
      description: 'Delete a specific field or entire entry from memory. ALWAYS call loadContext first to find the exact category and key before calling this tool. Use only when the user explicitly asks to forget, remove, or delete something.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Memory category: people, personal, preferences, goals, schedule, behaviour',
          },
          key: {
            type: 'string',
            description: 'Subject key in lowercase e.g. karam, sport, sleep_pattern',
          },
          field: {
            type: 'string',
            description: 'Field to delete. Omit to delete the entire key entry.',
          },
        },
        required: ['category', 'key'],
      },
    },
  },
]
