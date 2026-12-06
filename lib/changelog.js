// What changed in each version, newest first. Shown to team members when Serverboy is updated
// while they have it open ("What's new").
module.exports = [
  {
    version: '1.16.4',
    date: '2026-12-06',
    items: [
      'AI connector: a team member\'s AI no longer stops at "needs the Node apps permission" when deploying a Node.js app: it is told to run it in the website\'s folder with website_backend (and website_command for npm / node), which team members do themselves.',
      'The same hint comes with the refusal of the Node apps pages (for anyone who may manage websites).',
      'AI connector: the AI no longer reports a website without HTTPS as a problem; HTTPS stays optional.',
    ],
  },
  {
    version: '1.16.3',
    date: '2026-12-06',
    items: [
      'AI connector: new api_access tool changes who may use an API, per action (public, key or off), or with a template (open, website, managed, private, form).',
      'AI connector: new api_keys tool lists, creates and revokes API keys, with rights per API (read, create, update, delete). A new key is shown once.',
      'database_operation: createCollection takes JSON Schema validation and its indexes in one call (and refuses a collection that already exists), and the new setValidation changes the validation of an existing collection.',
    ],
  },
  {
    version: '1.16.2',
    date: '2026-12-05',
    items: [
      'APIs: a new API is now open to everyone by default: anyone can list, see, add, change and delete, without a key. Build first, lock later.',
      'When you are ready, switch any action to "Apps with a key" in the API\'s Setup tab (or use the quick choice "Website + my admin app" to lock only adding, changing and deleting), and make keys in the Keys tab. Existing APIs keep their settings.',
      'AI connector: create_api uses the same "open" default; the other templates (website, managed, private, form) are still there.',
    ],
  },
  {
    version: '1.16.1',
    date: '2026-12-05',
    items: [
      'AI connector: database_operation does any MongoDB operation for anyone who may change that database, without the Terminal permission: find, count, distinct, aggregate, insert one or many, update one or many (also upsert), replace, delete, indexes (for example a unique email for user accounts), and create, rename or drop collections.',
      'It stays inside that database: no JavaScript ($where, $function), $out / $merge only into the same database, Serverboy\'s own database stays owner-only, and "view" access only reads. Deleting or changing every document, or dropping a collection, must be confirmed.',
      'The AI no longer asks the owner for the Terminal permission for database or backend work: it is told which tools to use instead.',
    ],
  },
  {
    version: '1.16.0',
    date: '2026-12-05',
    items: [
      'Website backends: a developer runs the Node.js backend in their own website\'s folder themselves (Websites → Backend, or the AI connector), without the owner and without the "Node apps" permission. Serverboy installs its packages, starts it, and sends the whole website, or one path such as /api, to it.',
      'Each backend runs as its own system user with no sudo, in a locked-down service that sees only its website\'s folder: other websites, Serverboy, certificates, backups and home folders are hidden from it. It restarts by itself and starts on boot. Restart, stop, logs and remove are in the same window.',
      'Database logins without the owner: anyone who may change a database makes a user + password for it (MySQL: New login next to the database; MongoDB: Users) and gets the connection string for their app\'s .env. Developers limited to some databases only make new logins, never change existing ones.',
      'AI connector: new website_backend and create_database_user tools, also on website addresses (/mcp/site/<site>). The AI no longer sends developers to the owner for these.',
      'Deleting a website stops its backend; restoring it from Recently deleted starts it again.',
      'AI connector: shell commands for developers without the Terminal permission: website_command runs a command (npm run build, node seed.js, ls…) in their website\'s folder, as the website\'s own user inside the same walls as its backend.',
      'AI connector: the owner (and anyone with Terminal) can use run_command on a website address too; it starts in the website\'s folder.',
      'AI connector: fixed reading files in ChatGPT, which showed "{}": every tool answer now also comes as structured content (MCP 2025-06-18), and a file\'s text comes as its own block.',
      'AI connector: a tool that is not available says why (no Terminal permission, a look-only connection, or not on this website address) and what to use instead, instead of "Unknown tool".',
      'HTTPS is optional for websites: a new website works over plain http without a certificate. Add website has an unticked "Also get a free HTTPS certificate" choice, and the Websites list shows "http" with an "Add HTTPS" button for later.',
      'The AI connector no longer pushes HTTPS: it only gets a certificate when you ask for one.',
      'Messages has two tabs, People and Serverboy alerts, each with its unread count. Alerts show a red ! for a problem and a green ✓ for fixed.',
      'Messages: tick several conversations (or Select all; Shift-click ticks a range) to mark them read or unread, star or delete them together. "Mark all read" for a tab in one click.',
      'Messages: search (subject, text, people and replies), Unread and Starred filters, stars, and "Mark unread" on a conversation.',
      'Team members can delete conversations for themselves; others keep them, and a new reply brings one back.',
    ],
  },
  {
    version: '1.15.0',
    date: '2026-12-02',
    items: [
      'Recently deleted websites: deleting a website keeps it for 30 days (Websites → Recently deleted). Restore brings back its settings, test mode and preview link, HTTPS, its API folder and, if they were deleted too, its files. If a website with the same name was created since, Restore can replace it (and that one goes to Recently deleted, so you can switch back).',
      'Creating a deleted website again brings its APIs back by itself: API servers that still point to it get their routes written again.',
      'Deleting a website asks you to type its name, and warns when its API folder (and how many APIs) goes offline with it.',
      'Fewer alert messages: a problem that is not fixed is reminded after 1, 3 and 7 days, then once a week (it was every day).',
      'One problem is one conversation in Messages: its reminders and the "Fixed" message are added to it (and mark it unread) instead of filling the inbox with new messages.',
      'Messages: the owner can delete all of Serverboy\'s alert messages at once (Delete Serverboy alerts). Messages from people are kept.',
      'Reminders say how to stop them for something that is not a real problem: Ignore it on the server dashboard.',
      'Security: the terminal\'s WebSocket library (ws) is updated to 8.23.1, which fixes a memory-exhaustion issue.',
    ],
  },
  {
    version: '1.14.0',
    date: '2026-11-11',
    items: [
      'The owner decides who may use the AI connector: on for everyone by default, and it can be turned off for the whole team (Administration → Settings) or for one person (Administration → Users). Their tokens and connected apps stop working right away and work again when turned back on.',
      'Website addresses for the AI connector: each person gets one connector address per website (AI connector → Your website addresses, like https://<serverboy>/mcp/site/<website>). The AI signs in with that person\'s own login and works only on that website, so a developer can hand Claude "my website" without it guessing websites or endpoints.',
      'The AI can now build and change websites: new tools to list, read, write (text or images) and delete the files of a website, within the person\'s websites and the "Website files" permission. Works while the website is in test mode.',
      'Team members no longer see "Only the owner (super admin) can do this" for an address that does not exist: they get "There is no Serverboy endpoint …", and editing a website\'s Nginx settings explains how to change its pages instead.',
      'Import collection accepts JSON straight from MongoDB: Compass and mongosh output (ObjectId(\'…\'), ISODate(\'…\'), NumberLong, NumberDecimal, unquoted keys, comments, trailing commas…), mongoexport --pretty files, lists wrapped in {"documents": [...]}, and mongodump .bson files. Dates, ids and numbers are imported with their real MongoDB types, and large whole numbers keep every digit.',
    ],
  },
  {
    version: '1.13.2',
    date: '2026-11-11',
    items: [
      'Team members see only their own websites, databases and APIs everywhere: the dashboard no longer lists other Node apps or API servers, website API folders list only their databases, Tasks shows only the tasks they started, and the process list shows program names instead of full command lines.',
      'AI connector: new tokens default to "Look and manage" (within your access), and any token or connected app can be switched between "Only look" and "Look and manage" on the AI connector page.',
      'Websites in test mode no longer show "The site returns an error (503)": Serverboy checks them through the preview link, so they show as "In test mode" and only real errors are reported.',
      'The AI is told whose access it has and exactly which websites and databases it may change (new my_access tool), so it explains a refusal instead of guessing. "Create website" is no longer offered to people limited to specific websites.',
    ],
  },
  {
    version: '1.13.1',
    date: '2026-11-11',
    items: [
      'Health warnings can be ignored: the new Ignore button hides one for 7 days, 30 days or always. It leaves the dashboard count and the alerts (without a false "Fixed" message), and comes back with Stop ignoring under "ignored warnings".',
      'Addresses that only serve APIs (an API server\'s own address, or a website with only an API folder) no longer warn "Page not found (404)": they show as "API address (no home page)".',
    ],
  },
  {
    version: '1.13.0',
    date: '2026-11-10',
    items: [
      'Two-step login: after your password, a code from an authenticator app (Google Authenticator, Authy, 1Password…), with 10 recovery codes. Turn it on in My account.',
      'Approve logins on your phone: Serverboy sends a notification, you tap it and pick the number the login screen shows. A wrong number denies the login.',
      'Owners can require two-step login for everyone (Administration → Settings) and reset it for a team member who lost their phone (Users). Connecting an AI app also asks for the code.',
      'The Serverboy app: install Serverboy on your phone or computer from the browser (on iPhone: Share → Add to Home Screen). It opens like an app, with its own icon.',
      'Notifications on your phone or computer, even when Serverboy is closed: alerts (owner), team messages and login approvals. Sent by your own Serverboy, encrypted end to end, with no outside account needed.',
      'Serverboy\'s own backup now also keeps two-step login, notification devices and AI access.',
    ],
  },
  {
    version: '1.12.1',
    date: '2026-11-10',
    items: [
      'AI connector for the whole team: everyone (developers, viewers and other roles) can connect their own Claude or AI agent from AI connector, now also in the account menu at the top right of every page.',
      'Each person\'s AI only sees the tools their role allows (for example no backups or Terminal for a developer), so it stops trying things it may not do.',
    ],
  },
  {
    version: '1.12.0',
    date: '2026-11-09',
    items: [
      'AI connector (MCP): manage Serverboy by chatting with Claude or any other AI agent. Ask "Is my server healthy?" or "Create an API for the products collection in my shop website" and it does it.',
      'Claude (claude.ai and the Claude apps): Settings → Connectors → Add custom connector, paste the address from Serverboy → AI connector, and approve in Serverboy (Look and manage, or Only look).',
      'Claude Code, Cursor and other agents: make a token on the AI connector page; it shows the command to paste.',
      'Safe by design: the AI acts as you (your role, only your websites and databases), "Only look" access cannot change anything, it can never make tokens or change passwords, self-protection still applies, and everything it changes is in the activity log marked "(via AI: …)". Disconnect apps or revoke tokens any time.',
      'APIs are no longer stuck on one API server: New API lets you choose the API server, or set up a new one for the same database (each in its own website folder, or the same one).',
      'Move an API to another API server (API → Settings → API server), or all of them at once (API server → Move all APIs to…). Settings and keys move with it; in the same website folder its address stays the same.',
      'Deleting an API server first offers to move its APIs and keys to another one, so nothing is lost.',
    ],
  },
  {
    version: '1.11.0',
    date: '2026-11-09',
    items: [
      'APIs live inside your websites: each website has one API folder with a name you choose (for example shop.com/data-k3x9 instead of the easy-to-guess /api), and APIs from any of your databases can live in it.',
      'Groups are real sub-folders: Auth APIs at …/auth/login and …/auth/register, blog APIs at …/blog/posts. Serverboy refuses two APIs with the same address, also across databases.',
      'New API asks where it should live (a website\'s API folder, private for now, or its own address) and shows the full address as you type. API server → Settings → Address: put it in a website, move it, or take it out. The APIs page can rename a website\'s API folder in one go.',
      'The APIs page is organised by website → API folder → group, with the API servers that are not in a website yet and the collections without an API below.',
      'Fixed: a backup restored as a copy of an API server (for example smilo-quotes-restored-20261107-024723) showed up as a second, broken API server, and new APIs could be added to it. Copies are now marked, never get new APIs, and can be deleted or made separate in one click.',
      'Swagger, code examples, docs for AI and Diagnose use the website address; Diagnose checks that the website folder reaches the API and can write its routes again.',
      'Tutorials (Learn → Tutorials): 15 chapters about every part of Serverboy, in plain words. Websites, Databases and APIs are full step-by-step guides with buttons that open the right page; the others cover the basics for now.',
      'The ? button at the top opens the tutorial for the page you are on, the search box finds tutorials, and you can mark chapters as done.',
    ],
  },
  {
    version: '1.10.0',
    date: '2026-11-09',
    items: [
      'Serverboy protects itself: on the server it runs on, actions that would take Serverboy offline are refused with a clear reason, so it can no longer be deleted or stopped by accident.',
      'Websites: the site that serves Serverboy is marked "🛡 Serverboy itself" and cannot be deleted, disabled, put in test mode or edited (Enable SSL still works). No other website, API or 1-click app can take over its address.',
      'File Manager: Serverboy\'s program, data, settings file, service, the Node.js it runs on, its Nginx site and HTTPS certificate cannot be deleted, moved or changed, and neither can a folder that contains them.',
      'Services, processes and software: Serverboy and Nginx cannot be stopped or killed (Restart works), and Node.js, Nginx and certbot cannot be uninstalled.',
      'Firewall: ports 80 and 443 stay open on Serverboy\'s server (turning the firewall on opens them too). On every server, SSH cannot be stopped, blocked or have its last firewall rule deleted, because Serverboy works over SSH.',
    ],
  },
  {
    version: '1.9.1',
    date: '2026-11-07',
    items: [
      'Fixed: a copied API server folder (for example "smilo-quotes-restore" copied from "smilo-quotes") kept the original\'s name, port, PM2 entry and address, so all its requests went to the original and its own APIs answered 404. Diagnose now spots a copy, and "Make it independent" gives it its own name, a free port, its own database login and PM2 entry, and files Serverboy can change. The original is not touched.',
      '"Move to a free port" now also works when the folder belongs to root, and an address used by another app is never taken over.',
      'Deleting an API server no longer removes a web address that another app also uses, and Restart refuses to restart a copy (it would restart the original).',
    ],
  },
  {
    version: '1.9.0',
    date: '2026-11-07',
    items: [
      'Alerts (Administration → Alerts): hear about problems by email, Telegram, Slack, Discord or a webhook, and in your Serverboy inbox. Each has a Send test button.',
      'Serverboy watches your servers every 5 minutes (or 10, 15, 30): websites or Nginx down, services or Node apps crashed, disk or memory full, a server that cannot be reached, and HTTPS certificates expiring within 14 days. Backup, test-restore and deploy failures alert too.',
      'No alert spam: a problem must show up twice in a row, you get a "Fixed" message when it is gone, a reminder once a day while it lasts, and many problems at once arrive as one message.',
      'Choose what to alert about (warnings are off by default) and which servers to watch. Passwords and tokens are stored encrypted.',
      'Fixed: a new API could answer "404 Not found" for its first seconds. Saving now waits until the API server has really loaded the change, and the new API engine (v4) picks changes up instantly.',
      'APIs → Diagnose: one click checks the API server step by step (settings, setup, process, database, engine, the API, its data, a real request and the public address), says what is wrong in plain words and offers the next step as a button: Finish setup, Restart, Logs, Update engine, Fix the address or Publish.',
      'Fixed: two API servers could end up on the same port, and then one API answered "404: There is no API called …" (and showed "not running"). New API servers now avoid every port another app uses, setup checks that the answer really comes from the new API server, and Diagnose spots a taken port and offers "Move to a free port" (APIs, keys and address are kept).',
      'The API page warns when its API server is not running, with a Diagnose and fix button.',
      'When a test answers with no answer, an error or "no such API", the result offers Diagnose. When creating an API fails, the form says at which step and why it usually happens, with Try again (continues where it stopped) and Diagnose.',
    ],
  },
  {
    version: '1.8.0',
    date: '2026-11-07',
    items: [
      '1-click apps (Hosting → 1-click apps): install WordPress, n8n or Uptime Kuma with Docker in one click, on its own address with a free HTTPS certificate. Start, stop, update, see logs and remove them from the same page.',
      'Safe by default: apps listen only on the server itself, so Docker never opens a port past your firewall; passwords are generated for you and stored privately.',
      'Backups include 1-click apps: the WordPress database is dumped and briefly paused for a consistent copy, restore puts the whole app back, and test-restores check them too.',
      'Docker from the App Store now limits container log sizes so logs cannot fill the disk.',
    ],
  },
  {
    version: '1.7.0',
    date: '2026-11-07',
    items: [
      'Push to deploy: Node Apps → Deploys gives a webhook URL and secret for GitHub or GitLab. Every push to the app\'s branch deploys it; pushes during a deploy wait their turn.',
      'Safer deploys: the new version is built in a separate folder, so a failed build never touches the running app. If the new version does not start, Serverboy puts the previous one back by itself and sends you a message.',
      'Releases and one-click rollback: the last 3 versions are kept with their packages, so going back takes seconds.',
      'Kept between deploys: .env always, plus folders you list (for example uploads), so files your app saves are not lost on a deploy.',
      'Deploy keys for private repositories: Serverboy creates a read-only SSH key for the app; add it to the repository once.',
      'Esc now closes only the top window (closing a task log no longer closes the panel behind it).',
    ],
  },
  {
    version: '1.6.0',
    date: '2026-11-06',
    items: [
      'A new Home page: after logging in you land on Home, with a greeting, a live card for every server (status, CPU, memory, disk, last backup and the main problem) and your unread messages.',
      'Databases: a menu to show Your databases or System & internal. System databases (MongoDB admin / local / config, MySQL mysql / sys / …), Serverboy\'s own team database and test-restore copies are read-only, so nothing critical can be dropped, imported into or edited by accident. Serverboy\'s own database is visible to the owner only.',
      'No cloud storage? Choose to keep backups on the server only ("Don\'t warn me" on the dashboard, or in Backups → Settings) and the warning about it goes away. "Warn me again" brings it back.',
      'Releases: installing or updating now uses the newest published release, and Administration → Settings shows when a new one is out. Go back to an earlier version any time with SERVERBOY_VERSION=v1.5.0.',
      'Fixed: behind Nginx, every visitor looked like the same address, so five wrong passwords from anyone locked everyone out for 5 minutes and the activity log showed 127.0.0.1. Each visitor now has their own lock and real address.',
      'Security: HTTPS is enforced in browsers (HSTS) when Serverboy is opened over HTTPS, and the upload and terminal libraries were updated to fix known denial-of-service issues.',
      'Behind the scenes: automatic tests and checks run on every change, including a full install on a fresh Ubuntu server.',
    ],
  },
  {
    version: '1.5.0',
    date: '2026-11-06',
    items: [
      'Test-restores: Serverboy now proves your backups work. Every week (or month) after a scheduled backup it restores the newest one into temporary databases, from the cloud copy when there is one, checks the data can be read, and deletes them again. Your live data is never touched. Also on demand: Backups → Test a restore.',
      'A failed test-restore turns the dashboard red, sends you a message, and the next scheduled backup is tested again straight away.',
      'Serverboy backup (Administration → Settings): your servers and their logins, all settings and the team in one file encrypted with your passphrase. Download it any time, or let Serverboy copy it to cloud storage every day.',
      'Restore Serverboy from that file (or a cloud copy) on a new install in a few clicks: everything comes back, including SSH logins and backup settings.',
      'Backups now say clearly when MySQL is installed but not running, instead of skipping it.',
    ],
  },
  {
    version: '1.4.0',
    date: '2026-11-06',
    items: [
      'Backups (server menu → Security → Backups, owner only): MongoDB and MySQL databases, website and app folders, and server settings (Nginx, SSL certificates, PM2 list, firewall, crontabs).',
      'Automatic schedule (every 6 h, 12 h, day or week, in your time zone), Back up now, and keep the newest N backups.',
      'Cloud copy to any S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, DigitalOcean Spaces, MinIO) or Azure Blob. Keys stay in Serverboy; the server uploads straight to the cloud with short-lived links.',
      'Restore in a few clicks: replace the current data or restore under a new name or folder. A safety copy of the current data is taken first, files are checked before restoring, and backups that are only in the cloud are downloaded first.',
      'Warnings on the dashboard and a message in your inbox when a scheduled backup fails or no backup has run.',
    ],
  },
  {
    version: '1.3.0',
    date: '2026-11-05',
    items: [
      'Log in as (owner only): Administration → Users → Log in as opens a team member\'s account in a new browser tab, so you see exactly what they see. Your own login in your other tabs is not touched.',
      'That tab shows an orange bar on every page ("You are logged in as …") with an Exit button. It ends after 1 hour of no use, or 8 hours at most.',
      'Everything done in that tab is in the Activity log under the member\'s name, marked "done by admin via Log in as". Their password and email cannot be changed from there.',
    ],
  },
  {
    version: '1.2.2',
    date: '2026-10-31',
    items: ['Your photo in the top bar opens your account menu again: My profile, My account & password, Messages, Team, Administration and Settings (owner), All servers and Log out. Esc or a click elsewhere closes it.'],
  },
  {
    version: '1.2.1',
    date: '2026-10-31',
    items: [
      'APIs: if the public address gives 404 while Test works, the API page now says why (for example the domain was already a normal website) and offers Fix it, which points the address at the API. A website on the same domain keeps its pages and gets /api/ added.',
      'Publishing an API on a domain that already has a website now connects it to the API instead of leaving the old website in place.',
    ],
  },
  {
    version: '1.2.0',
    date: '2026-10-31',
    items: [
      'Light and dark theme for the whole app: use the sun/moon button in the top bar (Light, Dark, or Auto to follow your computer). Your choice is remembered.',
      'Dashboard live usage chart fixed: it now fits any screen width instead of stretching, and redraws when the window is resized.',
      'Polish: softer health alerts, cleaner page subtitles, better contrast in dark mode and a tidier sidebar on short screens.',
    ],
  },
  {
    version: '1.1.0',
    date: '2026-10-31',
    items: [
      'A whole new look: light and airy, white rounded cards, forest green and lime, the Inter font and line icons, with a matching dark mode.',
      'New sidebar with a server switcher card, and a top bar with the page title, Search anything (Ctrl/⌘ K), settings, help, messages and your photo.',
      'New dashboard: server status, live resources, a health score, a live usage chart, disks donut, top processes and system details.',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-10-31',
    items: [
      'Team and profiles: everyone has a profile with photo, title, contact details, time zone and recent activity. Edit yours under the account menu → My profile.',
      'Messages: the owner can write to one person, several or everyone (normal or important). You get a ✉ count in the top bar, can reply, and can write to the owner.',
      'Websites start in test mode: visitors see "Coming soon" and search engines stay away; share the preview link with your team or client. Only the owner can make a website live.',
    ],
  },
  {
    version: '0.9.1',
    date: '2026-10-31',
    items: [
      'APIs: a clean endpoint table again (method, address, what it does, who can use it), with a Test button on every row that shows the answer right there, and a Code button.',
      'The same endpoint table with Test is in Databases → a collection → APIs (click Endpoints).',
      'Less text on the API pages.',
    ],
  },
  {
    version: '0.9.0',
    date: '2026-10-31',
    items: [
      'Databases → a collection → APIs: the APIs that use this collection, with Try, Docs and + New API. The tree shows how many APIs each collection has.',
      'APIs are listed by database and collection again.',
      'API docs as Swagger (OpenAPI): every API with its options and fields, Try it out right in Serverboy (also before publishing), and openapi.json to download for Postman and other tools.',
    ],
  },
  {
    version: '0.8.0',
    date: '2026-10-31',
    items: [
      'New page: Software → Disk & cleanup. See which folders and files fill the disk, clean caches and old logs safely in one click, and see for each installed app whether it is still used (e.g. "MariaDB: 0 databases").',
      'Remove packages you no longer need, with a preview of exactly what goes and how much space it frees. System packages are protected.',
      'The dashboard shows how much space can be freed and which apps look unused.',
    ],
  },
  {
    version: '0.7.0',
    date: '2026-10-31',
    items: [
      'APIs have their own place (Hosting → APIs) and are no longer part of the Databases page.',
      'Make as many APIs as you like, also several for the same collection, each with its own rules: who may do what, which items, which fields.',
      'New, plain-language API pages: a 3-step "New API" form, a Playground to add, change, view and delete items and see the answers in plain words, and code you can copy.',
      'Existing APIs are converted when you click "Update engine"; their addresses and keys keep working.',
    ],
  },
  {
    version: '0.6.0',
    date: '2026-10-31',
    items: [
      'Databases: import a collection from a JSON, NDJSON or CSV file on your computer.',
      'Databases: a form to create and edit documents, with field types; switch to JSON at any time.',
      'Databases: only the database engines installed on the server are shown.',
      'PM2: stopping and starting the PM2 service works reliably; Serverboy no longer starts PM2 outside its boot service.',
      'Everyone gets a notice to refresh when Serverboy is updated, and the owner can send a message to the team.',
    ],
  },
  {
    version: '0.5.0',
    date: '2026-10-29',
    items: [
      'APIs: custom endpoints (saved queries and forms) and groups, several per collection.',
      'APIs: API portal with a reference for every endpoint, and .txt docs to download for AI assistants.',
      'Health: one-click fix when the PM2 boot service fails.',
    ],
  },
  {
    version: '0.4.0',
    date: '2026-10-28',
    items: ['APIs have their own page (Hosting → APIs) with endpoints, Try it, docs, keys and settings.', 'Per-user access to chosen websites and databases (view or edit).'],
  },
];
