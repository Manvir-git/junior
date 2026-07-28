export const tools = [
  {
    type: 'function',
    function: {
      name: 'tradebot',
      description: "Get REAL trading data from the local tradebot engine — ALWAYS use this for portfolio, positions, P&L, momentum-tracker, or backtest questions; NEVER answer these from memory or compute the numbers yourself (they are deterministic and must come from here). Returns exact JSON to relay to the user.",
      parameters: {
        type: 'object',
        properties: {
          resource: {
            type: 'string',
            enum: ['status', 'positions', 'pnl', 'trades', 'backtests', 'deciding-test', 'paper-fund'],
            description: 'status=live account cash/equity/P&L; positions=open holdings; pnl=realized+costs by day; trades=fills+rejections; backtests=saved backtest results; deciding-test=strategy-vs-index verdict; paper-fund=the live momentum-vs-Nifty paper tracker',
          },
          id: { type: 'number', description: 'A backtest id for full detail (use with resource="backtests")' },
        },
        required: ['resource'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'webSearch',
      description: 'Search the live web for current information — news, prices, products, trends, facts, anything you do not already know. Use this whenever the user asks to research, look up, find, check, or get the latest on something. Returns titles, URLs and snippets.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query, e.g. "AI hiring trends 2026" or "46mm apple watch screen protector price india"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchKnowledge',
      description: "Search the user's OWN ingested documents/notes (their personal knowledge base) for relevant passages. Use when the question is about the user's own files, notes, or saved docs rather than the live web.",
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to look up in the user\'s documents' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchEmails',
      description: 'Search the Gmail inbox for emails matching a query (by sender, subject, keyword, label, or date). Use when the user wants to find/look up a specific email: "find the email from Amazon", "search my inbox for the invoice", "any mail about the order". For "what emails today" use summarizeEmails; for "latest email from X" use getLatestEmails.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Gmail search query e.g. "from:amazon subject:order"' },
          maxResults: { type: 'number', description: 'Max results to return (default 5)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sendEmail',
      description: 'Draft an email for user confirmation. Always call this to show a preview — never send directly. For replies include threadId. For attachments pass attachmentPaths array (full file paths). Files selected via findFile are automatically included — no need to specify them again.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address' },
          subject: { type: 'string', description: 'Email subject. For replies prefix with "Re: "' },
          body: { type: 'string', description: 'Email body text' },
          threadId: { type: 'string', description: 'Gmail thread ID for replies' },
          inReplyTo: { type: 'string', description: 'Message-ID header of the email being replied to' },
          attachmentPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute file paths to attach e.g. ["/Users/manvir/resume.pdf"]. Leave empty if user already picked files via findFile.',
          },
        },
        required: ['to', 'subject', 'body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'summarizeEmails',
      description: "List all unread emails for today or a specific date as a numbered summary. Use for: 'what emails do I have today', 'summarize my inbox', 'any emails today', 'check my emails'. Do NOT use when user asks about a specific sender or says 'last email' — use getLatestEmails instead.",
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Date in YYYY-MM-DD format (defaults to today)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetchEmail',
      description: 'Fetch full content of a specific email by message ID. Also extracts and returns text from any attachments (PDFs, DOCX, etc.).',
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
      description: "Fetch the N most recent emails, optionally filtered by sender. Use for: 'last email from X', 'latest email', 'recent emails from Karam', 'reply to the most recent email from X'. Do NOT use for general inbox summaries — use summarizeEmails for 'what emails do I have today'.",
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'Number of latest emails to fetch (default 1)' },
          from: { type: 'string', description: 'Filter by sender name or email e.g. "karam"' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trackHabitGoal',
      description: 'Call this the MOMENT Manvir says he wants to CHANGE or BUILD a habit / improve some part of his life — e.g. "I wanna fix my sleep schedule", "I want to eat healthier / change my food habits", "I need to keep my room clean", "wake up earlier", "go to the gym daily", "cut my screen time", "study more". This remembers it as something he is working on so Junior ADAPTS from now on — references it, reminds/checks in, adjusts, and never undermines it. After tracking, help him set it up (offer a reminder/alarm/plan). domain = sleep|food|fitness|room|study|screen|money|social|other.',
      parameters: {
        type: 'object',
        properties: {
          goal:   { type: 'string', description: 'The habit in his words, e.g. "fix my sleep schedule", "eat healthier", "keep room clean"' },
          domain: { type: 'string', enum: ['sleep', 'food', 'fitness', 'room', 'study', 'screen', 'money', 'social', 'other'], description: 'Which area of life' },
          target: { type: 'string', description: 'Optional concrete target if he gave one, e.g. "in bed by 12:30", "gym 5x/week", "no phone after 11pm"' },
        },
        required: ['goal', 'domain'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listHabitGoals',
      description: 'List the habits Manvir is currently working on. Use when he asks "what am I working on", "what habits am I trying to build", or before advising so you align with his goals.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memoryMap',
      description: 'Junior\'s map of its OWN memory — what it knows, how much, how fresh, per store. Use when Manvir asks "what do you know?", "what do you remember about me?", "how much have you learned?", or to CHECK whether something is known before claiming/denying knowledge (pass query to see which stores mention it — an explicit "not known" answer beats guessing).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional: a specific thing/person/topic to locate in memory ("do I know X?")' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trackProject',
      description: 'Call this the MOMENT Manvir mentions a PROJECT or GOAL he is working on or planning — e.g. "I\'m building the shop deck", "I\'ve got an Amazon OA next week", "I\'m learning Rust", "shipping Junior v2", "applying to internships". Remembers it as in-flight WORK so Junior tracks it, references it, and follows up. Distinct from a habit (that\'s trackHabitGoal) — this is a concrete piece of work/goal with a next step. Capture the people involved so Junior links them.',
      parameters: {
        type: 'object',
        properties: {
          name:       { type: 'string', description: 'Short name of the project/goal, e.g. "shop deck", "Amazon OA prep", "learn Rust"' },
          kind:       { type: 'string', enum: ['project', 'goal'], description: 'project = building/shipping something; goal = an outcome to reach' },
          why:        { type: 'string', description: 'Optional: why it matters / the aim' },
          nextAction: { type: 'string', description: 'Optional: the concrete next step if known' },
          people:     { type: 'array', items: { type: 'string' }, description: 'Optional: people involved (names/keys), e.g. ["karam"]' },
          resolveWhen:{ type: 'string', description: 'Optional: what would mark it done, e.g. "OA submitted", "deck shipped"' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listProjects',
      description: 'List the projects/goals Manvir has in flight. Use when he asks "what am I working on", "what are my projects", or before advising so you align. Also surfaces STALE ones (untouched a while) so you can ask if they\'re still on.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateProject',
      description: 'Update a project/goal Manvir is working on: log a concrete update (note), set the next step (nextAction), mark it done (status:"done") or dropped (status:"dropped") or blocked (status:"blocked"). Closing it is important — it\'s what stops Junior from quoting stale, already-finished work later. Match by name.',
      parameters: {
        type: 'object',
        properties: {
          name:       { type: 'string', description: 'Which project (name or key)' },
          status:     { type: 'string', enum: ['active', 'blocked', 'done', 'dropped'], description: 'New lifecycle status' },
          note:       { type: 'string', description: 'A progress update, e.g. "submitted the OA", "deck shipped to prod"' },
          nextAction: { type: 'string', description: 'The next concrete step' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateHabitGoal',
      description: 'Update a habit Manvir is working on: mark it done (status:"done") when he\'s got it, drop it (status:"dropped") if he abandons it, or log progress (note). Match by goal text or domain.',
      parameters: {
        type: 'object',
        properties: {
          goal:   { type: 'string', description: 'Which goal (text or domain, e.g. "sleep")' },
          domain: { type: 'string', description: 'Or match by domain' },
          status: { type: 'string', enum: ['done', 'dropped'], description: 'Mark done or dropped' },
          note:   { type: 'string', description: 'A progress note (e.g. "slept by 12:15 tonight")' },
        },
        required: ['goal'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createReminder',
      description: 'Create a reminder/alarm/to-do in Apple Reminders for a specific time or date. Use when the user says "remind me to X", "set a reminder", "don\'t let me forget", "yaad dilana", "ping me at 5pm", "todo: X". For calendar meetings/events use createCalendarEvent instead.',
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
      name: 'listReminders',
      description: 'List the active (not-yet-completed) reminders in Apple Reminders. Use when the user asks "what reminders do I have", "show my reminders", "what am I reminded of".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'completeReminders',
      description: 'Dismiss / mark reminders as done in Apple Reminders — supports clearing MULTIPLE at once. Use when the user says "dismiss the reminder about X", "clear my reminders", "mark the walk reminder done", "clear all overdue reminders", "delete that reminder". Pass `title` to match one by name, `all: true` to clear every active reminder, or `overdue: true` for only past-due ones.',
      parameters: {
        type: 'object',
        properties: {
          title:   { type: 'string',  description: 'Substring of the reminder name to dismiss (matches all that contain it)' },
          all:     { type: 'boolean', description: 'Dismiss every active reminder' },
          overdue: { type: 'boolean', description: 'Dismiss only reminders whose due time has passed' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'summarizeMeeting',
      description: "Turn a meeting or call transcript into structured notes (summary, decisions, action items with owners, key points). Use when the user pastes/provides a transcript or says 'summarize this meeting', 'notes from this call', 'what were the action items'. Runs locally.",
      parameters: {
        type: 'object',
        properties: {
          transcript: { type: 'string', description: 'The full meeting/call transcript text to summarise.' },
          title:      { type: 'string', description: 'Optional meeting title/topic if known.' },
        },
        required: ['transcript'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'readFile',
      description: 'Read a file from disk — supports PDF, DOCX, XLSX, and plain text. Use the full absolute path.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'writeFile',
      description: 'Write or save text content to a file on disk at an absolute path. Use when the user says "save this to a file", "write X to ~/notes.txt", "create a file with this content", "export this".',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path' },
          content: { type: 'string', description: 'Text content to write' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'findFile',
      description: "Search for files using macOS Spotlight (fast, searches by filename and metadata). Use for: 'find my resume PDF', 'where is the Junior config file', 'find file named X'. Use this as the first attempt. If it returns no results, fall back to searchFiles. Optionally filter by fileType: pdf, doc, docx, image, video, audio.",
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Filename, topic, or hint e.g. "resume", "tax return 2025", "project proposal"' },
          mode: { type: 'string', enum: ['auto', 'name', 'content'], description: 'Search mode: name=filename only, content=file contents only, auto=smart default' },
          fileType: { type: 'string', description: 'Optional filter: pdf, doc, docx, image, video, audio, spreadsheet' },
        },
        required: ['description'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchFiles',
      description: "Search for files using Unix find command (thorough, searches by path, extension, date, size). Use ONLY as fallback when findFile returns no results, or when user explicitly asks to search by date/size/extension: 'all PDFs in Downloads', 'files modified this week', 'videos larger than 1GB'.",
      parameters: {
        type: 'object',
        properties: {
          directory: { type: 'string', description: 'Directory to search e.g. "~/Downloads", "~/Documents". Defaults to home.' },
          name: { type: 'string', description: 'Filename keyword to match (case-insensitive)' },
          extension: { type: 'string', description: 'File extension without dot e.g. "pdf", "mp4", "docx"' },
          modifiedDays: { type: 'number', description: 'Only files modified within this many days e.g. 7 for last week' },
          minSizeMB: { type: 'number', description: 'Minimum file size in MB' },
          maxSizeMB: { type: 'number', description: 'Maximum file size in MB' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getFileMetadata',
      description: 'Get detailed Spotlight metadata for a file — author, page count, creation date, image dimensions, GPS location, duration for videos. Use when user asks "who created this", "how many pages", "where was this photo taken".',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to the file' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'addMemory',
      description: "Save a NEW fact to memory that has never been stored before. Before calling this, call loadContext to check if the subject already exists — if it does, use updateMemory instead. Use when user shares new info: 'his number is X', 'I have a meeting with Y', 'remember that Z'.",
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Memory category: people, personal, preferences, goals, schedule, behaviour' },
          key: { type: 'string', description: 'Subject key in lowercase e.g. karam, hobbies, cat_name' },
          field: { type: 'string', description: 'Field name e.g. name, phone, works_at' },
          value: { type: 'string', description: 'Value to store' },
        },
        required: ['category', 'key', 'field', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'loadContext',
      description: "Load relevant memory context before answering personal questions. Call this when the question requires knowing Manvir's personal data, preferences, or stored facts. Do NOT call for general knowledge questions, system commands, or music requests. Slash syntax for single entry (most efficient): [\"people/karam\"]. Category alone returns key names only.",
      parameters: {
        type: 'object',
        properties: {
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Categories or slash-paths e.g. ["people/karam"] or ["personal"] or ["preferences"]',
          },
          query: {
            type: 'string',
            description: 'Topic filter — omit when using slash syntax.',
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
      description: "Change an existing stored fact. Use when user explicitly corrects or updates something already remembered: 'Karam moved to Delhi', 'my new number is X'. Always call loadContext first to confirm the key exists — if it doesn't exist yet, use addMemory instead.",
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Memory category: people, personal, preferences, goals, schedule, behaviour' },
          key: { type: 'string', description: 'Subject key in lowercase e.g. karam, hobbies, age' },
          field: { type: 'string', description: 'Field to update e.g. works_at, location' },
          value: { type: 'string', description: 'New value' },
        },
        required: ['category', 'key', 'field', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'deleteMemory',
      description: 'Delete a field or entire entry from memory. ALWAYS call loadContext first to find the exact key. Use only when user explicitly asks to forget something.',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Memory category: people, personal, preferences, goals, schedule, behaviour' },
          key: { type: 'string', description: 'Subject key in lowercase' },
          field: { type: 'string', description: 'Field to delete — omit to delete the entire key entry.' },
        },
        required: ['category', 'key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCalendarEvents',
      description: 'Read calendar events for a date or range. Use when user asks "what do I have today", "my schedule for tomorrow", "any meetings on Friday", "whats on my calendar this week" (days=7).',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Start date in YYYY-MM-DD format. Defaults to today.' },
          days: { type: 'number', description: 'How many days from the start date to include (1=just that day, 7=a week). Default 1.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createCalendarEvent',
      description: 'Add an event to the user\'s Calendar app. Use when user says "add to calendar", "schedule a meeting", "block time for X".',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Event title' },
          date: { type: 'string', description: 'Date in YYYY-MM-DD format' },
          time: { type: 'string', description: 'Start time in HH:MM (24h)' },
          durationMinutes: { type: 'number', description: 'Duration in minutes (default 60)' },
          notes: { type: 'string', description: 'Optional event notes' },
        },
        required: ['title', 'date', 'time'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'openApp',
      description: 'Open or switch to a macOS application. Accepts common aliases: "chrome" → Google Chrome, "code" → VS Code, "terminal" → Terminal, etc.',
      parameters: {
        type: 'object',
        properties: {
          appName: { type: 'string', description: 'App name or alias e.g. "chrome", "spotify", "terminal", "Google Chrome"' },
        },
        required: ['appName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'openURL',
      description: 'Open a URL, optionally in a specific browser. Use browser param when user says "open in Chrome", "search X in Firefox".',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full URL including https://' },
          browser: { type: 'string', description: 'Optional browser name: "chrome", "safari", "firefox"' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getBatteryStatus',
      description: 'Get current battery percentage and charging status. Use for any question about battery, charge level, how much charge is left, or if charging.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goingOutCheck',
      description: "Run Junior's going-out checklist (weather, reminders, battery) — ONLY when he is physically LEAVING RIGHT NOW and wants prep: 'I'm heading out', 'leaving now', 'about to step out'. DO NOT call this for a JUDGMENT question — 'should I go out?', 'is it good/safe to go out?', 'good time for a walk?', 'should I go for a walk?'. Those are NOT checklist triggers: you must REASON yourself across time, his place + its type, weather-as-safety, how he'd travel and his state (per the JUDGMENT rule) and give a real recommendation — never dump the weather checklist for a should-I question. Also skip for future plans ('I'll leave later', 'going out tomorrow').",
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getWifiNetwork',
      description: 'Get the name of the current Wi-Fi network.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'playMusic',
      description: "Play a specific song, artist, or album on Apple Music by name. Use ONLY when user names something specific: 'play Sidhu Moosewala', 'play GOAT album', 'play Levels by Karan Aujla'. Do NOT use for mood or feeling requests like 'something chill', 'something sad', 'party music', 'focus music' — use createSmartPlaylist for those. Use action='download' for offline saving, action='suggest_downloads' for recommendations.",
      parameters: {
        type: 'object',
        properties: {
          query:  { type: 'string', description: 'Song, artist, or album name e.g. "Sidhu Moosewala", "No Shortcut Arjan Dhillon"' },
          action: { type: 'string', enum: ['play', 'download', 'suggest_downloads'], description: 'play (default), download, or suggest_downloads' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createSmartPlaylist',
      description: "PRIMARY tool for all mood-based and feeling-based music requests. Use when user asks for music by mood, energy, or feeling: 'play something chill', 'something sad', 'party music', 'focus music', 'late night vibes', 'gym music', 'something relaxing'. Queries Manvir's personal library of 2000 mood-tagged songs — always prefer this over playMusic for any mood request. Also use for: 'make a playlist of X', 'create a playlist for Y mood'. Do NOT use when user names a specific song, artist, or album.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query e.g. "punjabi romantic", "arijit singh hits", "bollywood 2023 party"' },
          name:  { type: 'string', description: 'Playlist name — defaults to the query if not provided' },
          limit: { type: 'number', description: 'Max songs to search for (default 40)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCurrentTrack',
      description: 'Get the currently playing or paused track in Apple Music.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setRepeatMode',
      description: 'Set Apple Music repeat mode. Use when user says "repeat this song", "loop", "repeat all", "turn off repeat".',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['off', 'one', 'all'], description: 'off=no repeat, one=repeat current song, all=repeat playlist' },
        },
        required: ['mode'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setShuffleMode',
      description: 'Turn shuffle on or off in Apple Music.',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true to shuffle, false to play in order' },
        },
        required: ['enabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'likeTrack',
      description: 'Save a song to Junior\'s internal preference registry so it plays more often in personalized queues. Use ONLY when user says \'remember that I like this\', \'save this to my preferences\', \'add to my favorites list\'. Do NOT use for \'love this song\' or \'heart this\' — use loveCurrentTrack for those. If no song/artist given, uses the current track.',
      parameters: {
        type: 'object',
        properties: {
          song:   { type: 'string', description: 'Song title (omit to use current track)' },
          artist: { type: 'string', description: 'Artist name (omit to use current track)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'loveCurrentTrack',
      description: 'Love or unlove the currently playing track in Apple Music (the heart button in Apple Music itself). Use when user says \'love this\', \'heart this\', \'unlike\', \'unlove\'. Do NOT use for general expressions of liking a song — use likeTrack to save to Junior\'s preference registry.',
      parameters: {
        type: 'object',
        properties: {
          love: { type: 'boolean', description: 'true to love, false to unlove' },
        },
        required: ['love'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rateCurrentTrack',
      description: 'Rate the currently playing track. Use when user says "rate this 4 stars", "give this 3/5".',
      parameters: {
        type: 'object',
        properties: {
          rating: { type: 'number', description: 'Stars 0–5' },
        },
        required: ['rating'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'controlMusic',
      description: "Control Apple Music playback. Use for pause, next, previous, stop. action='play' means RESUME paused playback only — do NOT use action='play' to start a new song, use playMusic instead.",
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'pause', 'next', 'previous', 'stop'], description: 'Playback action' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setVolume',
      description: 'Set system volume. Use when user says "volume up/down", "set volume to X%", "make it louder/quieter".',
      parameters: {
        type: 'object',
        properties: {
          level: { type: 'number', description: 'Volume level 0-100' },
        },
        required: ['level'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sendWhatsAppMessage',
      description: 'Send a WhatsApp message to a contact. Looks up phone number from Contacts app, opens WhatsApp pre-filled, and auto-presses Send.',
      parameters: {
        type: 'object',
        properties: {
          contactName: { type: 'string', description: 'Contact name e.g. "Harmander", "Karam"' },
          message: { type: 'string', description: 'Message text to send' },
          phone: { type: 'string', description: 'Phone number with country code e.g. "+919876543210" — use this to skip Contacts lookup' },
        },
        required: ['contactName', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'callContact',
      description: 'Place a real phone call through the Mac (FaceTime iPhone relay). Resolves "my brother"/"mum"/any contact name via the family model + Contacts. Use ONLY when the user explicitly asks to call someone — never proactively.',
      parameters: {
        type: 'object',
        properties: {
          who: { type: 'string', description: 'Who to call — a relation ("my brother", "mum") or a contact name ("Harmander")' },
        },
        required: ['who'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setAudioOutput',
      description: 'Switch audio output device — e.g. from Mac speakers to JBL headphones or AirPods. Use when user says "play on JBL", "switch to headphones", "use AirPods".',
      parameters: {
        type: 'object',
        properties: {
          deviceName: { type: 'string', description: 'Device name or partial name e.g. "JBL", "AirPods", "MacBook speakers"' },
        },
        required: ['deviceName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listAudioOutputs',
      description: 'List all available audio output devices. Use when user asks what audio devices are available.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getClipboard',
      description: 'Read the current contents of the clipboard. Use when user says "what\'s in my clipboard", "read clipboard", "what did I copy".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setClipboard',
      description: 'Copy text to the clipboard. Use when user says "copy this to clipboard", "put X in my clipboard".',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to copy to clipboard' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getDiskSpace',
      description: "Returns disk space only. Do NOT use this — use getSystemStats instead, which returns disk space plus RAM and CPU in one call. Only use getDiskSpace if user asks specifically for disk space and nothing else.",
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getSystemStats',
      description: 'Get disk space, RAM, and CPU usage together. Use when user asks "system stats", "how is my Mac doing", "memory usage", "CPU".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'checkSystemHealth',
      description: 'Run the Junior system supervisor — checks all background processes, data-flow pipelines (is data still flowing/fresh), tool error rates, and dependencies, as a checkbox report. Use when user asks "is everything working", "are you healthy", "what\'s broken", "system status", "is data flowing", or to self-diagnose when something seems off.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lockScreen',
      description: 'Lock the Mac screen. Use when user says "lock my screen", "lock the Mac", "lock screen".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'takeScreenshot',
      description: 'Take a screenshot of the current screen and save it to disk. Optionally pass name as a short descriptive label for the filename. Returns the saved file path — use sendEmail with attachmentPaths to send it to anyone.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short descriptive label for the screenshot filename, e.g. "chrome_fast_com" or "calendar_view"' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getProcessInfo',
      description: 'Check if a specific process is running and get its CPU/memory stats. Also lists top processes by memory when no name given. Use when user asks "is X running?", "how much memory is X using?", "is my project running?", "what\'s using the most RAM?".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Process name or keyword to search for, e.g. "node", "racing", "chrome". Omit to list top processes.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getRunningApps',
      description: 'List all currently open/running applications (user-facing GUI apps only). Use when user asks "what apps are open", "what\'s running", "running apps".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'runShellCommand',
      description: 'Run a shell command on this Mac and return the output. Use for: kill a process (kill -9 <pid>), check if a port is open (lsof -i :3000), ping a server, run a script, check network (ifconfig), list files, run project commands. Always get the PID first via getProcessInfo before killing. Never use for: rm -rf, sudo, disk operations.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run e.g. "kill -9 1234", "lsof -i :3000", "ping -c 3 google.com"' },
          timeout: { type: 'number', description: 'Timeout in seconds (default 10, max 60)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getIMessageChats',
      description: 'List recent iMessage conversations with last message preview. Use when user says "show my iMessage chats", "who messaged me", "recent iMessage conversations".',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Number of conversations to show (default 10)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'readIMessages',
      description: 'Read the message history with a specific contact on iMessage. Use when user says "read messages from X", "open iMessage with X", "what did X say".',
      parameters: {
        type: 'object',
        properties: {
          contact: { type: 'string', description: 'Contact name e.g. "Karam", "Mom"' },
          limit: { type: 'number', description: 'Number of recent messages to return (default 15)' },
        },
        required: ['contact'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sendIMessage',
      description: 'Send an iMessage to a contact. Looks up their phone from Contacts if needed. Starts an iMessage session so follow-up messages go to the same person.',
      parameters: {
        type: 'object',
        properties: {
          contact: { type: 'string', description: 'Contact name, phone number, or Apple ID email e.g. "Karam", "+919876543210"' },
          message: { type: 'string', description: 'Message text to send' },
        },
        required: ['contact', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'deleteIMessageChat',
      description: 'Delete an iMessage conversation with a contact. Use when user says "delete iMessage chat with X", "clear conversation with X".',
      parameters: {
        type: 'object',
        properties: {
          contact: { type: 'string', description: 'Contact name to find and delete conversation for' },
        },
        required: ['contact'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setDarkMode',
      description: 'Toggle macOS dark/light mode. Use when user says "dark mode on", "light mode", "switch to dark theme".',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true for dark mode, false for light mode' },
        },
        required: ['enabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setBrightness',
      description: 'Set screen brightness. Use when user says "brightness 50%", "make screen brighter/dimmer", "reduce brightness". Requires: brew install brightness.',
      parameters: {
        type: 'object',
        properties: {
          level: { type: 'number', description: 'Brightness 0–100' },
        },
        required: ['level'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setDoNotDisturb',
      description: 'Toggle Do Not Disturb / Focus mode. Use when user says "do not disturb on", "turn on focus mode", "stop notifications", "DND off".',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true to enable DND/Focus, false to disable' },
        },
        required: ['enabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scanWifiNetworks',
      description: 'Scan and list nearby or saved Wi-Fi networks. Use when user says "show wifi networks", "what networks are nearby", "available wifi".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switchWifiNetwork',
      description: 'Connect to a Wi-Fi network by name. Works for saved networks (no password needed) and new networks (provide password). Checks if already connected internally — do NOT call scanWifiNetworks or getWifiNetwork before calling this.',
      parameters: {
        type: 'object',
        properties: {
          ssid: { type: 'string', description: 'Network name (SSID) to connect to' },
          password: { type: 'string', description: 'Password for the network (omit for saved networks or open networks)' },
        },
        required: ['ssid'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toggleWifi',
      description: 'Turn Wi-Fi on or off. Use when user says "turn off wifi", "wifi on", "disable wifi".',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true to turn on, false to turn off' },
        },
        required: ['enabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toggleBluetooth',
      description: 'Turn Bluetooth on or off. Requires blueutil (brew install blueutil).',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true to turn on, false to turn off' },
        },
        required: ['enabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scanBluetoothDevices',
      description: 'List nearby and paired Bluetooth devices — shows which are connected, nearby (with signal strength), or out of range. Use when user asks to scan/list/check Bluetooth devices.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'connectBluetoothDevice',
      description: 'Connect to a paired Bluetooth device by name. This will steal/take over the connection even if the device is connected to another phone or computer — most BT speakers/headphones only support one connection at a time.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Device name or partial name e.g. "JBL", "AirPods", "6splus"' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'disconnectBluetoothDevice',
      description: 'Disconnect a Bluetooth device by name.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Device name or partial name' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setVSCodeSetting',
      description: 'Change a VS Code setting by writing to settings.json. Use when user says "change VS Code theme to X", "set font size to 14", "enable word wrap in VS Code".',
      parameters: {
        type: 'object',
        properties: {
          key:   { type: 'string', description: 'Setting key e.g. "workbench.colorTheme", "editor.fontSize", "editor.wordWrap"' },
          value: { type: 'string', description: 'Setting value e.g. "One Dark Pro", "16", "on"' },
        },
        required: ['key', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCurrentDateTime',
      description: 'Get the current date and time in IST. Always call this when asked about time or date.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getMacActivity',
      description: 'Get a summary of Mac activity (apps used, time spent, browser URLs, files open) for the last N hours. Use for: "what have I been doing?", "what was I working on?", "how long did I use X?"',
      parameters: {
        type: 'object',
        properties: {
          hours: { type: 'number', description: 'How many hours back to look (default 4)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getHabitTrends',
      description: 'Get longitudinal habit analysis: focus trends, HRV trends, step count trends, why habits are changing, and specific recommendations. Use for: "how are my habits", "what are my trends", "am I improving", "why is my HRV low", "how is my focus".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'controlYTMusic',
      description: 'Control YouTube Music playback. Works for both the YouTube Music desktop app and YouTube Music in Chrome.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'pause', 'next', 'previous', 'like'], description: 'Playback action' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCurrentYTTrack',
      description: 'Get the currently playing track on YouTube Music.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchAndPlayYT',
      description: 'Search for and play on YouTube Music. Only use when user explicitly says "youtube music" or "yt music". For all other play requests use playMusic instead.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Song name, artist, or playlist to search for' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'playYouTubeVideo',
      description: 'Play an actual VIDEO on YouTube (youtube.com) in the browser on the Mac. Use when the user says "play the video of X on youtube", "play X video", "watch X on youtube", or "play X on youtube" (regular YouTube, NOT "youtube music"). Opens the top matching video and plays it.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The video to search for and play (song, title, or topic)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sharePlaylist',
      description: 'Share or copy a playlist from one music platform to another. Use when user says "share my [name] playlist to Spotify", "copy playlist to Spotify", "move [name] playlist from Apple Music to Spotify".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Playlist name e.g. "Romantic", "Chill vibes"' },
          from: { type: 'string', description: 'Source platform: "apple_music" (default) or "spotify"' },
          to:   { type: 'string', description: 'Target platform: "spotify" or "apple_music"' },
        },
        required: ['name', 'to'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'processOutreach',
      description: "Research a job or company and generate a personalized outreach email DRAFT. Does NOT send anything — creates a draft for Manvir to review and approve. Use when user says 'reach out to X', 'apply to X', 'draft a mail for X role'. Pass a JD URL or pasted JD text.",
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'JD URL (https://...) or full pasted job description text' },
        },
        required: ['input'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'playSpotify',
      description: 'Play a song or artist on Spotify. Use when user says "play X on Spotify" or "open Spotify and play X".',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Song name, artist, or playlist to search for. Leave empty to just resume Spotify.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'playMoreLikeThis',
      description: 'Play more songs similar to the currently playing track in Apple Music.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'addToPlaylist',
      description: 'Add the currently playing song to an Apple Music playlist. Use when user says "add to playlist X" or "save this to X playlist".',
      parameters: {
        type: 'object',
        properties: {
          playlistName: { type: 'string', description: 'Name of the playlist to add the current track to' },
        },
        required: ['playlistName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'addToQueue',
      description: 'Add the currently playing song to Up Next queue in Apple Music. Use when user says "add to queue" or "play this next".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchAndPlayCatalog',
      description: 'Fallback Apple Music search. Use ONLY when playMusic fails or user explicitly says \'search Apple Music for X\' or \'find X on the Apple Music catalog\'. Do NOT call this as the first attempt — always try playMusic first.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Song, artist or album to search for on Apple Music catalog' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateJobProfile',
      description: 'Update the applicant profile used in outreach draft emails. Call whenever the user mentions their name, phone, LinkedIn, GitHub, email, skills, or any personal detail relevant to job applications.',
      parameters: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: ['name', 'phone', 'linkedin', 'github', 'email', 'skills', 'summary'], description: 'Which field to update. summary = 1-2 sentence bio used in cold emails.' },
          value: { type: 'string', description: 'New value. For skills, comma-separated e.g. "LLM, Python, Node.js". For phone, include country code e.g. "+91 9876543210".' },
        },
        required: ['field', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'findJobs',
      description: 'Search LIVE job listings (LinkedIn, Naukri, Instahyre, Remotive) matching Manvir\'s saved job profile — real current openings with application links. Use whenever he asks to find jobs, job roles, openings, hiring companies, vacancies, or where to apply.',
      parameters: {
        type: 'object',
        properties: {
          role:   { type: 'string', description: 'Role/title to search, e.g. "AI engineer". Omit to use his saved profile roles.' },
          cities: { type: 'array', items: { type: 'string' }, description: 'Preferred cities, e.g. ["Bangalore","Hyderabad","Pune"] or ["remote"]. Omit for profile defaults.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'setJuniorMode',
      description: 'Set Junior\'s operating mode. Use when user says "active mode", "silent mode", "private mode", "focus mode", "go quiet", "stop observing", "start observing".',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['active', 'silent', 'private'], description: 'active=full awareness+proactive, silent=observe but don\'t speak unless asked, private=stop reading screen entirely' },
        },
        required: ['mode'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sendPushNotification',
      description: "Send a native push notification to Manvir's iPhone even when the app is closed. Use for proactive alerts, reminders, or anything time-sensitive that can't wait for him to open the app.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Notification title (short, 1-5 words)' },
          body:  { type: 'string', description: 'Notification body text (1-2 sentences max)' },
          badge: { type: 'number', description: 'Badge count on app icon (default 1)' },
        },
        required: ['body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recallMemory',
      description: "Search conversation history and relationship memory. Use when user asks 'remember when', 'what did X say about', 'did Y ever mention', 'what happened with', or any question about past conversations with people.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural language query, e.g. "remember when Karam told me about MCP" or "what did Harmander say about his Masters"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'showMedia',
      description: 'Show an image/photo/screenshot, or play a video, on screen (the presence overlay). Use when the user asks to see a picture or play a local media file — "show me…", "put X on screen", "play that clip". src = an absolute local file path (~ allowed) OR a full http(s) URL. Aliases: showImage, playVideo.',
      parameters: {
        type: 'object',
        properties: {
          src:     { type: 'string', description: 'Absolute local path (e.g. /Users/you/pic.png, ~ allowed) or full http(s) URL' },
          kind:    { type: 'string', enum: ['image', 'video'], description: 'Inferred from extension if omitted' },
          caption: { type: 'string', description: 'Optional caption/title shown under the media' },
        },
        required: ['src'],
      },
    },
  },
]

// Tool relevance is now decided PER-QUERY by embedding selection (src/agent/toolSelector.js)
// over ALL tools (built-in + MCP) — the old hardcoded INTENT_TOOL_NAMES map is gone.
// Simple/common commands never reach the LLM tool path at all: the regex fast-paths
// (media gate, direct-dispatch) intercept them first, so this only feeds the harder queries
// where semantic selection is the right call. `intent` kept for signature compatibility.
export function getToolsForIntent(_intent) {
  return tools
}
