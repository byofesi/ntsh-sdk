# NTSH

Long-term memory for you and your household that Claude can use and NTSH can't read. Claude saves and finds your records: the people in your household, contacts, journal entries, trips, expenses, property maintenance, predictions, and reference material such as checklists and routines. Records are encrypted on your computer before they are sent.

It works in Claude Code and in Cowork sessions that run on your computer. It doesn't work in chat on claude.ai or on a phone, because your keys stay on your computer.

## Set up

1. Install [Node.js](https://nodejs.org) 20 or later.
2. Create an account at [ntsh.fyi/create-account](https://ntsh.fyi/create-account) and save your keys. The last step shows one command that connects your computer: run it in a terminal, choose 1 and paste your keys.
3. Ask Claude: "What is my NTSH balance?"

NTSH uses prepaid credits, bought on the NTSH website. See [pricing](https://ntsh.fyi/pricing). The plugin can show you a link for adding credits; it never makes a payment.

## Things to ask

- "Save that Ridge Septic pumped the septic tank today for $380." Later: "When was the septic tank last pumped, and who did it?"
- "Log our trip to Spain from 3 to 17 May." Later: "How many days have I spent in Spain in the last 12 months?"
- "Save our bedtime routine for the babysitter." Later: "What's the bedtime routine?"
- "Show what we spent by category last month."

## What it does

- **Runs** one program with Node.js, from the `server` folder of this plugin. It downloads nothing and has no dependencies.
- **Connects** only to `api.ntsh.fyi`, over HTTPS. It sends your encrypted records and a few readable details that NTSH needs to sort them, such as dates. The [Privacy Policy](https://ntsh.fyi/legal/privacy-policy) lists them. Your encryption keys are never sent.
- **Reads** your keys from the `.ntsh` folder in your home folder. It doesn't read your other files, your chat history or Claude's own memory.
- **Saves** what you ask Claude to keep, or clearly expect it to keep. Changes only add to a record unless a value is named to be replaced.
- **Deletes** only when you ask. Before a record is replaced or deleted, an encrypted copy of it is kept on your computer, in the same `.ntsh` folder.

Your records are kept until you delete them. You can delete your whole account with the [NTSH SDKs or API](https://ntsh.fyi/docs).

Claude reads the records it looks up in order to answer you, as it reads anything else in a conversation.

## Troubleshooting

- **The server doesn't start:** check that `node --version` shows 20 or later, then restart Claude.
- **"NTSH is not set up on this computer":** do step 2 above.
- **"The NTSH balance has run out":** ask Claude for the link to add credits. Nothing is lost while the balance is empty.

More help: [Using MCP](https://ntsh.fyi/docs/mcp#troubleshooting), or email contact@ntsh.fyi. Report a security problem to the same address.

The code in `server` is built from the [source on GitHub](https://github.com/byofesi/ntsh-sdk/tree/main/mcp). MIT licensed. Use of NTSH is subject to the [Terms of Use](https://ntsh.fyi/legal/terms-of-use).
