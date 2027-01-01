---
name: cometchat
description: Add CometChat chat, voice and video calling to a web or mobile app. Use when the user asks to add chat, messaging, calling or push notifications with CometChat; to build a chat app or a clone of one; to migrate from another chat provider (Sendbird, Stream Chat, Twilio Conversations, Ably Chat, Agora Chat, Amazon Chime SDK Messaging, Firebase/Firestore, MirrorFly, PubNub, Pusher, Socket.IO, Supabase, TalkJS or Tencent Cloud Chat); to upgrade a CometChat UI Kit; or to work with CometChat credentials, users, groups, webhooks or the REST API.
compatibility: Installing the skills needs a shell with Node.js 18+ (npx) in the user's project. The UI Kit skills cover React, Angular, React Native, iOS, Android and Flutter apps. The CometChat MCP server works in any agent that supports remote MCP servers.
metadata:
  author: CometChat
  version: "1.0"
---

# CometChat

CometChat provides chat, voice and video calling for web and mobile apps through UI Kits
(prebuilt components), SDKs (build your own UI) and a REST API (server side). Docs:
https://www.cometchat.com/docs

Follow these steps in order. Stop at the first one that works in your environment.

## Ground rules

- Work inside the user's existing app. Don't scaffold a separate demo project.
- Never create a new CometChat app or change anything in the user's CometChat account
  unless the user asks. Ask before any account change, and before deleting anything.
- Never invent App IDs, regions, keys or API names. Read them from the user's project,
  the CometChat MCP server, or the docs.
- The Auth Key is for development only. In production the user's server creates an
  auth token for each user, and the app logs in with that token.
- Keep credentials out of version control.

## 1. Install the CometChat Agent Skills (recommended)

If you can run shell commands in the user's project, run this in the app's folder
(in a monorepo, the app package, not the repo root):

```bash
npx @cometchat/skills add
```

The installer detects the platform, installs that platform's skills for Claude Code,
and connects the CometChat MCP server (`--no-mcp` skips that). For another agent, pass
`--ide`: `cursor`, `codex`, `copilot`, `windsurf`, `gemini`, `kiro`, `cline`,
`continue`, `antigravity`, `replit` or `aider`, or `--ide all`.
For an agent not in that list (OpenCode, Amp, Roo Code and others), install the pack with
the skills CLI (Node.js 22.20+) and connect the MCP server in step 2:
`npx skills add cometchat/cometchat-skills -a <agent>`. The `-a` values are listed at
https://www.cometchat.com/docs/agent-skills#more-agents-through-the-skills-cli

Then reload the skills (restart the agent if it doesn't pick them up) and follow the
`cometchat` skill. It plans the work with the user, shows which files it will create or
change, and writes the code once the user approves. If you can't reload or restart in this
session, don't stop here: read the `SKILL.md` files the installer just wrote (it prints the
folder) and follow the `cometchat` skill from there; if you can't read them either, carry on
with step 2.

Most agents load new skills in the same session (in Claude Code the user can run
`/reload-skills` if they don't appear; in Gemini CLI, `/skills reload`). The MCP server
the installer adds usually connects only after the agent restarts. Until it connects, the
skills can read the docs from the website: the `cometchat` skill says the server isn't
connected and asks the user whether to wait for it or continue on the web docs (a migration
doesn't ask; it continues). When you finish, tell the user to
restart the agent once (Claude Code then asks them to approve `cometchat`) so the skills can
use the server and fetch their credentials. Per-agent steps:
https://www.cometchat.com/docs/agent-skills#after-installing

| The user's project | Install | Then ask |
| --- | --- | --- |
| React, Angular, React Native, iOS, Android or Flutter (any of their usual setups) | `npx @cometchat/skills add` | `add chat to my app`, or `add voice and video calling to my app` |
| Calling only, with your own call UI (no UI Kit) | `npx @cometchat/skills add --family <js-calls, react-native-calls, ios-calls, android-calls or flutter-calls>` | `add voice and video calling with my own call UI`, or `add voice and video calling to my app` — with only a `*-calls` family installed there is no UI Kit calling skill for the shorter phrase to reach, so either works |
| Android chat with your own UI (Chat SDK v5) | `npx @cometchat/skills add --family android-sdk` | `build chat with my own UI using the CometChat Android SDK` |

Calling is part of the UI Kits, so each UI Kit family installs its calling skill too and uses
the kit's built-in call buttons and incoming-call UI. Pick a `*-calls` family only when the
app doesn't use a CometChat UI Kit and you're writing the call UI yourself.

The skills build with the current UI Kits: React v7, Angular v5, React Native v5,
iOS v5, Android v6 and Flutter v6.

- **The installer fails** (no network, no write access to the npm cache or the agent's
  skills folder, or a sandbox that blocks `npx`): skip to step 2.
- **No app in the folder yet**, or the installer can't tell the platform (for example
  at a monorepo root): create the app or `cd` into it first, or name the platform with
  `--family react|angular|react-native|ios|android|flutter`.
- **The app uses an older UI Kit**: ask `upgrade my CometChat <platform> UI Kit from vX to vY`.
  The migration skill upgrades it. Adding chat on an older UI Kit stops with a version
  conflict until it's upgraded.
- **The app uses another chat provider**: CometChat has a migration guide for 14 of them.
  - Sendbird, Stream Chat or Twilio Conversations: ask `migrate my app to CometChat`; the
    skills migrate these themselves.
  - Ably Chat, Agora Chat, Amazon Chime SDK Messaging, Firebase/Firestore, MirrorFly, PubNub,
    Pusher, Socket.IO, Supabase, TalkJS or Tencent Cloud Chat: read that provider's guide and
    follow it, at `https://www.cometchat.com/docs/fundamentals/migrating-from-<provider>.md`
    with `<provider>` one of `ably`, `agora`, `amazon-chime`, `firestore`, `mirrorfly`,
    `pubnub`, `pusher`, `socketio`, `supabase`, `talkjs` or `tencent`. Read it from the
    website each time rather than from memory, so you follow the current version.
  - Before exporting real chat data, get explicit approval for the source and separate staging App ID and Region. Show a dry run, import and verify in staging, then ask separately and show a fresh dry run before production writes. Never reuse cleanup state for a different source or destination.
  - All the guides, and how the import works:
    https://www.cometchat.com/docs/fundamentals/data-import-and-migration.md
- **A whole app or a clone**: ask `build a <app name> clone` or describe the app.
- **Check the setup**: `npx @cometchat/skills doctor` checks Node.js, the platform, the
  MCP server in each agent's config, and whether its docs and account tools answer.

Full guide: https://www.cometchat.com/docs/agent-skills

## 2. Connect the CometChat MCP server

Use this if the installer didn't connect it, or if you can't run `npx` at all.
A server added to the agent's config usually connects only after the agent restarts. If it
isn't available yet, carry on with step 3 now and tell the user to restart once at the end.

- URL: `https://mcp.cometchat.com/mcp` (remote, HTTP)
- Claude Code: `claude mcp add --transport http cometchat https://mcp.cometchat.com/mcp`
- Other agents: add the URL as a remote MCP server in the agent's MCP settings.
  Steps for Claude, Cursor, Windsurf, VS Code and Lovable:
  https://www.cometchat.com/docs/mcp-server#connect-from-your-agent

The docs tools work without signing in: `search_cometchat_docs`,
`fetch_cometchat_doc_page`, `list_cometchat_bundles` and
`get_cometchat_implementation_bundle` (ready-made recipes per platform). Read the
`cometchat://skills/overview` resource first.

The account tools (`cometchat_*`) act on the user's account after they sign in; the first
call opens the sign-in page in their browser. For credentials: `cometchat_whoami`, then
`cometchat_list_apps`, ask which existing app to use, then `cometchat_get_app_credentials`.
Write the values into the project's env or config file; don't echo them back. If the user
can't sign in, ask them to copy the credentials from the dashboard.

Full guide: https://www.cometchat.com/docs/mcp-server

## 3. Without skills or MCP: read the docs directly

- Find a page's path in the index: https://www.cometchat.com/docs/llms.txt. It lists
  the main pages directly and links a per-product index for everything else (the SDK
  and UI Kit pages are there), for example
  https://www.cometchat.com/docs/_llms/chat-and-messaging/ui-kits/react.txt
- JavaScript Chat SDK: one index lists its current pages, with integration rules and
  verified facts, and one large file holds the text of those pages (its first lines say
  how many of them it holds):
  https://www.cometchat.com/docs/sdk/javascript/llms.txt
  https://www.cometchat.com/docs/sdk/javascript/llms-full.txt
- Every page is available as Markdown: add `.md` to its URL, for example
  https://www.cometchat.com/docs/ui-kit/react/overview.md
- A path that doesn't exist returns HTTP 404. An older cached response may instead show the
  docs home (`# Home`) with HTTP 200; either way the path is wrong, so look it up in the index.
- Versions: a path with a version segment (`/v4/`, `/v5/`, `/v6/`) is that specific version;
  the start-here paths below are current.
- Plans and prices: https://www.cometchat.com/pricing.md (Markdown, written for agents).
  Read it instead of quoting prices or plan limits from memory.

Start from the overview for the user's platform:

| Building | Start here |
| --- | --- |
| A chat UI with prebuilt components | `/ui-kit/<react, angular, react-native, ios, android or flutter>/overview` |
| Chat with your own UI | `/sdk/<javascript, react-native, ios or flutter>/overview`, and `/sdk/android/overview` |
| Voice and video calling | `/calls/<javascript, react-native, ios, android or flutter>/overview` |
| Server-side operations | `/rest-api/chat-apis` |

All paths are under https://www.cometchat.com/docs.

## Facts to get right

These four come from the CometChat dashboard → your app → Credentials:

| Item | Used for |
| --- | --- |
| App ID | Every SDK and UI Kit init, REST API URLs |
| Region (`us`, `eu` or `in`) | SDK init, REST API URLs |
| Auth Key | Client login during development only |
| REST API key (`fullAccess` or `authOnly`) | Server-side REST calls, in the `apikey` header. Never in client code |

An auth token, for production client login, comes from the user's server:
`POST /users/{uid}/auth_tokens`.

- REST API base URL: `https://<appId>.api-<region>.cometchat.io/v3`
- Initialize, then log in, then render. A UI Kit component rendered before `init` and
  `login` finish shows a blank screen.
- Users and groups are identified by `uid` and `guid` from the user's own system.
  New apps include test users `cometchat-uid-1` through `cometchat-uid-5`.
- In production, create the CometChat user when the user signs up in the app (REST API),
  and log in with an auth token minted on the server.
- Remove SDK listeners when the screen or component that added them goes away.

## Before you finish

- The app builds, and chat loads for a test user.
- Credentials come from the user's env or config file, not hard-coded, and that file
  is ignored by version control.
- The Auth Key isn't used in a production build (or the user knows it must be replaced
  by server-side auth tokens).
- Tell the user what you changed and what they still need to do, such as adding real
  users or setting up push notifications.
