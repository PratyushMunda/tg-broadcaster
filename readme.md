# 🔥 TG Broadcaster – Multi-UserBot VC Broadcaster

Automate sending personal messages to all participants in a Telegram voice call.  
Connect multiple Telegram accounts (userbots) and broadcast messages to everyone in a live call.

---

## 🚀 Quick Start

### 1. Prerequisites
- Node.js 18+
- A Telegram Bot Token (from [@BotFather](https://t.me/BotFather))
- Telegram API credentials for each userbot account

### 2. Get Telegram API Credentials
For **each account** you want to use as a userbot:
1. Go to [https://my.telegram.org/apps](https://my.telegram.org/apps)
2. Log in with the phone number of that account
3. Create a new app → get **API ID** (number) and **API Hash** (string)

### for login use
1. change the url of Miniapp inside .env and webapp/app.js
2. for local setup recomended to use "cloudflared tunnel --url http://localhost:3000"
3. update this url in you bot url
### 3. Setup

```bash
# Install dependencies
npm install

# Copy env file
cp .env.example .env

# Edit .env and add your bot token
nano .env
```

### 4. Run

```bash
npm start
```

---

## 📱 Bot Commands

| Command | Description |
|---|---|
| `/start` | Show help menu |
| `/add` | Add a userbot account (API ID → API Hash → session/phone) |
| `/list` | List all connected userbots |
| `/remove <n>` | Remove userbot #n |
| `/getvc <chat_id>` | Fetch participants from a live VC in that chat |
| `/broadcast <chat_id>` | Broadcast a message to all VC participants |
| `/status` | Show bot status and queue size |

---

## 🔑 Adding Userbots

### Option A: Session String (Recommended – no re-auth needed)
1. Generate a session string once using a tool like [StringSession Generator](https://t.me/StringSessionBot)  
2. Use `/add` → enter API ID → API Hash → paste the session string  
3. The session is saved to `data/store.json` and auto-reconnects on restart

### Option B: Phone Number (Live auth in bot chat)
1. Use `/add` → enter API ID → API Hash → enter phone number (e.g. `+923001234567`)
2. Bot will ask you to enter the Telegram login code sent to your phone
3. If 2FA enabled, it will ask for your password too
4. Session is saved automatically after successful auth

---

## 📢 Broadcasting Workflow

```
/broadcast -1001234567890
  ↓
Bot fetches VC participants
  ↓
You send the message
  ↓
Bot sends it to everyone using round-robin across all userbots
```

### How Rate Limiting Works

Telegram allows roughly **20 messages per minute** per account before rate-limiting.

- Messages are distributed **round-robin** across all connected userbots
- Each bot waits **3.5 seconds** between sends (safe limit)
- If a `FLOOD_WAIT` error hits, that bot pauses for the required cooldown
- Users with privacy settings will be skipped automatically

### Example capacity:
| Userbots | Messages/min | 100 users | 500 users |
|---|---|---|---|
| 1 | ~17 | ~6 min | ~30 min |
| 3 | ~51 | ~2 min | ~10 min |
| 5 | ~85 | ~1.2 min | ~6 min |
| 10 | ~170 | ~35 sec | ~3 min |

---

## 📂 File Structure

```
tg-broadcaster/
├── src/
│   ├── bot.js              # Main bot logic & command handlers
│   ├── userbotManager.js   # MTProto client management
│   ├── broadcastQueue.js   # Rate-limited round-robin sender
│   └── sessionStore.js     # JSON persistence for userbot sessions
├── data/
│   └── store.json          # Auto-generated, stores sessions
├── .env                    # Your config (never commit this!)
├── .env.example            # Template
└── README.md
```
## Issue
1. dont work on channels with large participants
---

## 🔒 Security Notes

- `data/store.json` contains **Telegram session strings** – treat it like a password file
- Add `data/` and `.env` to `.gitignore` before pushing to any repo
- Sessions give full account access – only run this on a trusted server

---

