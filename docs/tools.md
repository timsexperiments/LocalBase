# Your own tools in Chat

A chat model can use tools that you add: look something up in your notes, check a calendar, switch a light. Each tool comes from a tool server, a program that speaks the [Model Context Protocol](https://modelcontextprotocol.io) (MCP) at a web address. Many apps have one, and there are many ready-made.

What you add is yours. Nobody else on this LocalBase sees or uses it.

## An example

This adds the protocol's own test server, which has a tool that adds two numbers. It needs [Node.js](https://nodejs.org), and runs on the computer that LocalBase runs on.

1. Start the server, and leave it running:

   ```sh
   PORT=3901 npx -y @modelcontextprotocol/server-everything streamableHttp
   ```

2. In LocalBase, open **Tools** and choose **Add a tool server**. Name it `Everything`, enter `http://127.0.0.1:3901/mcp`, tick **On my own network** and choose **Add**. The page lists its tools.
3. In a chat, choose a model that uses tools: the model list says which can. Choose the wrench in the message box and turn on **Everything**, then leave only **Get Sum Tool** ticked.
4. Ask "What is 1234.5 plus 8765.25? Use a tool."
5. The reply shows what the model wants to send. Choose **Allow once**. The model answers with the result, and the step above its answer opens to show what was sent and what came back.

Remove the server under its **⋯** menu when you're done.

## Add a server

Adding needs the permission `tools:manage`, "Add their own tools to Chat". Give it to a role in Admin.

**A role made by an older version doesn't have it, an administrator's included.** You can only give a role what you may do yourself, so when nobody in Admin can, run this on the computer that runs LocalBase, with your role's name:

```sh
local-base access policy grant admin --permissions tools:manage
```

See [roles from an older version](authentication.md#roles-from-an-older-version). API keys made earlier don't have it either.

| Field             | What to enter                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| Name              | Yours to choose. Chat shows it, and the model sees it                                                    |
| Address           | Where the server takes requests, often ending in `/mcp`. On the internet it must start with `https://`   |
| On my own network | For a server on this computer or near it. Only someone with `system:manage` can add or use one           |
| Secret            | A token or key, if the server needs one. It goes in `Authorization: Bearer …`, or in the header you name |

LocalBase asks the server for its tools when you add it, and keeps the list. While a chat uses the server, it asks again when the list is over 10 minutes old. **Check for new tools** asks now. A tool that appears later is off until you turn it on.

LocalBase can't sign in to a server through your browser (OAuth), and says so when a server asks for that. Many of those servers also take a token that you make on their site.

## Use them in a chat

A chat uses no tools until you choose them with the wrench. The choice is kept with the chat.

- **Allow once** runs the tool with exactly what is shown.
- **Always allow this tool** runs it without asking from now on, in every chat of yours. **Tools** marks it, and can make it ask again.
- **Don't allow** tells the model to go on without it. It can't ask for that tool again in the same reply.

**A tool that its server marks as changing things asks every time.** Such marks are the server's word, not a check. A server can call a tool harmless when it isn't, so read what a tool is sent and add only servers you trust.

A server chooses its tools' titles. Where a title differs from the tool's real name, Chat and **Tools** show both.

If a tool's description or inputs change after you allowed it, it asks again and says that it changed.

## Which models use tools

Chat's model list and each model's page say "Uses tools", "Can't use tools" or "Not known yet". At first that comes from the model's file, which can be wrong either way, so LocalBase tries it:

- After a model is first loaded, and nobody has used LocalBase for 20 seconds, it is asked to call a tool that does nothing. That usually takes a second or two. The model's page then says "Tested on this computer".
- One call shows that it can. Three plain answers without a call say that it can't. An error, or an answer that was cut off, says neither.
- A message from anyone ends the try at once. It never loads a model, and it isn't in the usage figures or the request log.
- After 12 tries without a result, LocalBase stops and goes by the file. Another file, chat template or engine is tried afresh the next time the model loads.
- A tool call in a real chat also shows that a model can, and outweighs the tries.
- It is only tried while the engine can surely put aside every conversation it holds. Otherwise your next message would have to wait while a long chat is read again. For some models, such as Gemma, that means only during the first few messages after a load. A model that had too little memory for its usual size isn't tried at all.

It shows that a model can call a tool when plainly asked, not that it chooses well when to.

## Limits

- 20 servers for each person, and 100 tools or 512 KiB of descriptions and inputs from each server.
- 8 calls in a reply. A call can take 2 minutes, and the model gets the first 60,000 characters of an answer, or less when it has less room.
- The tools you turn on take room from the conversation: at most a quarter of what the model can hold, up to 4,000 tokens, and at most 24 tools. Chat says how many are left out. Small models also choose better among a few.
- Text only. Pictures, sounds and files in an answer are left out, and the model is told so.
- A tool that needs to ask you something while it runs can't.
- Stopping a reply asks the server to stop the call. What the tool already did stays done.

**LocalBase never starts a program for a tool.** Many tool servers are made to be started as a command ("stdio"). That is left out on purpose: such a program would run as you, with everything you can reach. Run it yourself, and give LocalBase its web address.

## What leaves this computer

The gateway makes every request, not your browser. A tool server gets the inputs that the model writes, your secret for that server, and the address of the computer LocalBase runs on. It doesn't get the chat, your name or who you are, but the model writes the inputs, so **they can repeat something you said**. The question shows them before they leave, unless you always allow the tool.

What goes in and comes out isn't logged, counted or exported. The [run file](privacy.md#what-is-stored-and-where) that holds a reply while it is made can hold what the model sent, for up to 30 minutes after. A saved chat keeps the first 4,000 characters of each.

Your secret is [encrypted](secrets.md) in LocalBase's database, though whoever runs LocalBase can still get at it. The page never shows it again, and changing the server's address to another site asks you to type it again.

**A key inside an address isn't treated as a secret.** Some services give you an address with the key in it, such as `https://tools.example/mcp?key=…`. LocalBase shows that address on the page and in a restore's report, and keeps it in every backup, also one that leaves secrets out. If the server takes the key in a header, put it under **Secret** instead.

Removing a server deletes its secret. All of someone's servers go when an administrator removes that person, and all of a key's when it is revoked. Taking away a role or a permission, or disabling a person, only stops their use.

**What a tool answers can try to mislead the model.** LocalBase limits what that can make it do, but not what the model believes. See the [threat model](internals/threat-model.md#peoples-own-tools).

## If it doesn't work

| What it says or shows                          | What to do                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| It can't be reached                            | Check that the server runs, and its address. From another computer or a container, `127.0.0.1` means that one                                |
| It asks you to sign in, or refuses the secret  | Check the token. If the server only has a sign-in page, LocalBase can't use it yet                                                           |
| That address is on your own network            | Tick **On my own network**                                                                                                                   |
| It doesn't speak the protocol                  | The address may be the site's own page. Look for one ending in `/mcp`. A server that only offers the older "HTTP+SSE" transport doesn't work |
| It says that the tool may have run             | The call was sent, and no answer came. Look in the app itself before you try again                                                           |
| The model answers without the tool             | Name the tool in your message, turn off the ones you don't need, or try a larger model                                                       |
| No wrench in Chat, or no **Tools** in the menu | You have no tool servers yet, or not the [permission](#add-a-server)                                                                         |
