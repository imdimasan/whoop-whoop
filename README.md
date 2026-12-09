# 🤖 Whoop Whoop Telegram Moderation Bot

An AI-powered Telegram moderation bot with comprehensive content classification system, image analysis, and community-driven reporting. Specializes in detecting drugs, suspicious job offers, gambling, ticket fraud, financial schemes, scams, and crypto spam.

## ✨ Features

- **🎯 Multi-Category Detection**: Comprehensive content classification for drugs, jobs, gambling, tickets, financial schemes, scams, and crypto spam
- **🖼️ Image Analysis**: Photos are checked by an OpenAI vision model, including ads that consist only of pictures
- **👥 Community Reports**: Users can report messages with `/report` command for community-based moderation
- **⚙️ Interactive Settings**: Group-specific configuration via inline keyboard interface
- **🧩 Topic Switches**: Admins turn individual moderation topics off per group (all are on by default)
- **🛡 Whitelist**: Admins exempt trusted users (e.g. advertisers) from moderation per group
- **🗄️ Database-Driven**: PostgreSQL storage for persistent settings and message-based reporting
- **🚫 Direct Actions**: No warning system - immediate mute or ban on the AI verdict
- **🧠 Smart Context Analysis**: Advanced AI prompts with context-aware detection and false positive prevention

## 🚀 Quick Start

### 1. Prerequisites

- Node.js 24 installed (the OpenAI SDK requires Node 22+)
- Telegram Bot Token (from @BotFather)
- OpenAI API Key with access to `gpt-6.1-terra` (or another model listed in `src/config/models.ts`)
- PostgreSQL Database (Railway, Supabase, etc.)

### 2. Installation

```bash
# Clone or download this project
cd whoop-whoop

# Install dependencies
npm install

# Run the setup wizard
npm run setup:env
```

### 3. Configuration

The setup wizard will ask for:

- **Telegram Bot Token**: Get from @BotFather on Telegram
- **OpenAI API Key**: Get from https://platform.openai.com/api-keys
- **Bot Username**: Your bot's username (default: yourbotname_bot)
- **Database URL**: PostgreSQL connection string
  - Example: `postgresql://username:password@host:port/database`

Optional environment variables:

- `OPENAI_MODEL`: classification model, one of `gpt-6.1-terra` (default), `gpt-6-sol`, `gpt-6-luna` (see `src/config/models.ts`); any other value stops the bot at startup
- `IMAGE_ANALYSIS_DAILY_LIMIT`: max images checked per UTC day (default `500`, `0` turns image analysis off)
- `IMAGE_MIN_CONFIDENCE`: minimum confidence (0-1) for acting on an image-based verdict (default `0.8`)

### 4. Running the Bot

```bash
# Development mode (with hot reload)
npm run dev

# Production mode
npm run start:prod

# Or build and run separately
npm run build
npm start
```

### 5. Deploying on Railway

- Set the bot's `DATABASE_URL` to the reference variable `${{Postgres.DATABASE_URL}}` so it connects over the private network. Do not paste the public `*.proxy.rlwy.net` URL: it stops working as soon as the database's public TCP proxy is removed or changed, and the running bot keeps the stale address.
- The bot keeps moderating while the database is unreachable (settings, reports and moderation history are disabled until it is back) and logs `Database is unavailable` on every retry, so check the logs after changing database settings. Once a group's settings are cached, its messages do not wait for the database: records, `/report` and `/stats` run beside message handling. While the database hangs, a group's first message after a start or after a settings change, and `/settings` with its buttons, can still wait 5–10 s for it.
- `railpack.json` starts the bot with `node dist/index.js` instead of `npm start`: only then the process receives `SIGTERM` and can shut down gracefully. Leave "Custom Start Command" in the service settings empty (or set it to `node dist/index.js`), otherwise it replaces this.
- Set the draining time (service settings → Deploy, or the `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` variable) to `40` seconds. Railway's default is `0`: the old deployment is killed right after `SIGTERM`. With `40` it finishes the message it is handling (the bot allows itself 35 s) and confirms it to Telegram; a message that takes longer is not confirmed, so the new deployment gets it again.
- Run exactly one replica, and do not run the bot locally with the production token: Telegram allows one poller per token. During a deploy the old and new instances overlap for a few seconds; a settings change made in one reaches the other at once (Postgres `LISTEN/NOTIFY`, log line `Listening for policy changes of other processes`).
- `engines.node` in `package.json` keeps Node.js at major version 24; each build installs the newest 24.x release that is at least 14 days old.

## 🔧 Bot Setup in Telegram

1. **Add bot to your group**:

   - Search for your bot by username
   - Add it to your group

2. **Make bot an administrator**:

   - Go to group settings → Administrators
   - Add your bot as admin
   - **Required permissions**:
     - ✅ Delete messages
     - ✅ Restrict members
     - ✅ Ban users

3. **Configure group settings**:

   - Send `/settings` in the group (admin only)
   - Set mute duration and report thresholds per group
   - Switch moderation topics off or whitelist trusted users if needed

4. **Test the bot**:
   - Send `/start` in the group
   - Send `/help` to see available commands

## 📋 Available Commands

- `/start` - Initialize the bot (works in both private chats and groups)
- `/help` - Show help message and bot focus areas (auto-deletes after 60 seconds)
- `/stats` - View moderation statistics and bot permissions (group only, auto-deletes after 45 seconds)
- `/settings` - Interactive group configuration with inline keyboard (admin only)
- `/report` - Report a message by replying to it (group only, community-based moderation)

## ⚙️ How It Works

### 1. **AI-Powered Content Classification**

The bot uses advanced AI classification to detect and categorize content into:

- **Drug-related content**: Sales, advertisements, drug names, slang, controlled substances
- **Job offers**: ANY job mentions, employment offers, suspicious hiring (very strict detection)
- **Gambling content**: Casino promotions, betting sites, gambling advertisements, online casinos pushed with a bonus, promo code, link or referral (also when phrased as a question or a story), recruiting for online casinos and betting (an ordinary vacancy at a land-based casino, or at the office or studio of a licensed gambling company in Georgia, is a job offer; questions about visiting a casino in Batumi or Tbilisi, warnings and job seekers are not gambling)
- **Ticket sales**: Event tickets, concert tickets, sports tickets
- **Financial schemes**: Loans, credits, fast-money offers, get-rich-quick promises (NOT regular sales)
- **Scams & dubious services**: Fake documents (driver's licenses, certificates), paid "problem solving" with authorities, data lookups, selling bank cards or accounts, money-recovery fraud (NOT legitimate local services)
- **Crypto spam**: Buying crypto from strangers for a premium («доплата 2%», the bait of a money-laundering scheme), selling it below the market, P2P earning schemes and recruiting people with bank cards for them, crypto investment offers and giveaways (NOT exchange offices, exchange at the market rate or paying in crypto)
- **Default content**: Normal chat, regular marketplace sales, legitimate business ads

### 2. **Image Analysis**

- Photos are classified by the same model and rules as text (OpenAI vision), so ads made only of pictures (pills, a cannabis leaf and «Пишите») are caught too
- The image is checked when the post has no real text (fewer than 10 letters or digits, e.g. only emoji) or when its text contains a link (URL, hidden link, @username, `t.me/…`, URL button); otherwise the text alone is classified
- Albums are checked as one post, images sent as files are checked too; stickers, GIFs and videos are not
- An image-based verdict acts only at confidence ≥ `IMAGE_MIN_CONFIDENCE`, and the ban notice says the picture decided it
- A daily cap (`IMAGE_ANALYSIS_DAILY_LIMIT`) bounds the cost during raids; if the download or the cap prevents an image check, the post is judged by its text

### 3. **Action Levels**

- **Mute**: ticket sales — a temporary restriction (the group's mute duration) and a warning that stays in the chat; the post is kept so members can `/report` it
- **Ban**: every other topic — the post (with the rest of its album) is deleted and the sender is banned permanently

### 4. **Community Reporting System**

- Users reply to problematic messages with `/report` command
- Message-based tracking (not user-based) with PostgreSQL storage; message ids repeat across groups, so reports are counted per group
- Configurable threshold per group (default: 10 reports, range: 1-30)
- Automatic ban when threshold reached with community notification
- Prevents spam reports with duplicate detection

### 5. **Database-Driven Settings**

Each group can configure via `/settings` command:

- **Mute Duration**: 5 minutes to 24 hours (configurable per group)
- **Report Threshold**: 1-30 reports needed for ban (default: 10)
- **Moderation Topics**: every topic (drugs, jobs, gambling, tickets, financial, scam, crypto) can be switched off. Messages are still classified as before, but a verdict in a switched-off topic is only logged (`Topic is switched off in this chat`); with every topic off the AI is not called at all. A post that makes a second, separate offer in a topic that is still on (e.g. concert tickets and a vacancy in one post) is acted on for that topic (`acting on another topic of the post`). All topics are on by default, and topics added later start switched on
- **Whitelist**: messages of these users are not moderated at all (new, edited and albums), and reports against them do not count. Tap «➕ Добавить» and reply to the bot's prompt with one or more usernames, each with @ or as a t.me link (`@username`, `t.me/username`); a word without @ is not taken, so ordinary words in the answer are never whitelisted. Tap a name to remove it. The whitelist matches the sender, never a username mentioned in the text, so add the account that actually posts. A username is pinned to the first account seen with it in the group, so whoever gets the username later is not trusted. Up to 50 users per group
- Settings persist across bot restarts with PostgreSQL storage
- Admin-only configuration with inline keyboard interface: every button checks that an admin pressed it

## 🔒 Security & Privacy

- Bot processes text messages and photos for moderation
- Message reports stored in PostgreSQL database
- Group settings stored with chat ID only
- Message texts and photos are sent to OpenAI for classification and processed under its API data policy; the Telegram user id is sent only as a keyed hash (`safety_identifier`)
- No personal data stored beyond moderation needs

## 🛠️ Troubleshooting

### Bot not responding:

- Check bot token is correct
- Ensure bot is administrator in the group
- Check bot has required permissions
- Verify database connection

### Moderation not working:

- Verify OpenAI API key is valid and has credits
- Check bot has delete messages permission
- Look at console logs for error messages
- Test with `/stats` command
- If OpenAI is unavailable, text messages are left without moderation (there is no keyword fallback, it banned ordinary sellers); the log reports `AI classification keeps failing` after every 20 such messages
- Some hacking-service ads are rejected by OpenAI's cyber safeguard (`Classification blocked by OpenAI cyber policy` in the log); such a post stays and needs a `/report`

### Database issues:

- Verify DATABASE_URL is correct
- Check PostgreSQL server is accessible
- Look for connection errors in logs

### Photos are not checked:

- A photo with a caption of 10+ letters and no link is judged by its caption only (by design)
- Look for `Daily image analysis limit reached` or `Image download failed` in the logs
- `Classification usage` log lines show `imageTokens` when an image reached the model

### A message was not moderated:

- `Sender is whitelisted, moderation skipped`: the sender is in the group's whitelist (`/settings` → 🛡 Белый список)
- `Topic is switched off in this chat`: the verdict's topic is off in `/settings` → 🧩 Темы модерации, and the post makes no separate offer in a topic that is on
- `Whitelisted username is used by another account, moderating`: the username moved to another account after it was pinned; remove the entry and add it again if the new account is trusted

### User gets banned accidentally:

- Check user ID in database moderation logs
- Use `/stats` command to view recent moderation actions
- Check console logs for moderation decisions and AI confidence scores
- `Verdict reused for a repeated text`: the same text got this verdict within the last 6 hours (repeats are not sent to the AI again)
- Review AI classification reasoning in logs

### How to find username by user ID:

```bash
# Using curl to get user information
curl -X POST "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getChatMember" \
  -H "Content-Type: application/json" \
  -d '{
    "chat_id": "<CHAT_ID>",
    "user_id": "<USER_ID>"
  }'
```

## 📝 Development

### Project Structure

```
src/
├── config/          # Configuration and prompts
├── handlers/        # Message, settings, and moderation handlers
├── helpers/         # Classification, image and album helpers
├── interfaces/      # TypeScript definitions
├── services/        # OpenAI and database services
├── database/        # PostgreSQL connection
├── utils/           # Logging utilities
└── index.ts         # Main bot file
```

### Key Files

- `src/services/openai.ts` - AI analysis and content classification
- `src/handlers/settings.ts` - Interactive settings interface with inline keyboards (topics, whitelist)
- `src/services/chat-policy.ts` - Cached per-group policy: switched-off topics, the whitelist and the /settings values
- `src/services/policy-events.ts` - Tells other running instances about policy changes (Postgres LISTEN/NOTIFY)
- `src/helpers/background-tasks.ts` - Work that must not hold up message handling (records, reports, stats); drained on shutdown
- `src/handlers/moderation.ts` - Message processing and action handling
- `src/services/database.ts` - PostgreSQL operations and moderation tracking
- `src/helpers/image-gate.ts` - When a post's image is checked (no real text, or a link)
- `src/helpers/image-input.ts` - Picking and downloading the image from Telegram
- `src/config/prompts/content-classification.md` - AI prompts for content classification
- `src/config/models.ts` - OpenAI models the bot may use
- `src/config/prompts/image-posts.md` - Extra rules for photo posts
- `src/helpers/classify-content.ts` - Content classification logic

### Adding Custom Detection

Modify prompts in `src/config/prompts/content-classification.md`:

- Content classification categories: `drugs`, `jobs`, `gambling`, `tickets`, `financial`, `scam`, `crypto`, `default`
- Update detection rules and examples
- Image verdicts below `IMAGE_MIN_CONFIDENCE` are only logged; text verdicts act at any confidence
- Add a new category to `CONTENT_TYPES` in `src/interfaces/i-content.ts`, give it an action in `src/helpers/get-action.ts` and a name for the `/settings` topics menu in `topicLabels` (`src/config/messages.ts`)

## 🎯 Bot Focus Areas

### Primary: Multi-Category Content Moderation

- **Drug-related content**: Sales, advertisements, drug names, slang
- **Job offers**: ANY job mentions, employment offers, suspicious hiring (very strict)
- **Gambling content**: Casino promotions, betting sites
- **Financial schemes**: Loans, credits, fast-money offers (NOT regular sales)
- **Scams & dubious services**: Fake documents, paid "problem solving" with authorities, other fraudulent services
- **Crypto spam**: Buying crypto for a premium, selling below the market, P2P earning schemes, signals and investment pools, giveaways behind a wallet connect
- **Ticket sales**: Event tickets, concert tickets
- Analyzes both text and image content (OpenAI vision)
- Immediate action without warnings

### Secondary: Community Safety

- Community-driven reporting system via `/report` command
- Group-specific moderation settings via `/settings`
- Transparent moderation actions with auto-deleting notifications
- Message-based tracking (not user-based) for fair moderation

## 🤝 Support

If you encounter issues:

1. Check the console logs for error messages
2. Verify your API keys and database connection
3. Ensure bot has proper permissions in the group
4. Test with `/stats` and `/settings` commands
5. Check database connectivity and table creation

---

**Note**: This bot requires OpenAI API access and PostgreSQL database, which may incur costs based on usage. Monitor your usage dashboards accordingly.
