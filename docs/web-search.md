# Web search in Chat

A chat can search the web and answer with its sources. It is off until you connect a search service. Use [SearXNG](https://docs.searxng.org/) if you can: it is free, you run it yourself, and it asks other search engines for you. [Any other service](#use-another-search-service) that answers in JSON works too, such as a paid one or a program of your own.

LocalBase only asks the service. You set it up and look after it yourself, with its own settings.

## Set it up

1. Install SearXNG on this computer or another one of yours. Most public instances don't allow use by programs. With Docker, in an empty folder:

   ```sh
   mkdir searxng
   docker run -d --name searxng --restart unless-stopped -p 127.0.0.1:8080:8080 -v "$PWD/searxng:/etc/searxng" searxng/searxng
   ```

   There are [other ways](https://docs.searxng.org/admin/installation.html).
2. Let it answer in JSON, which it doesn't by default. Change this in [its settings file](#searxngs-own-settings), then restart it, here with `docker restart searxng`:

   ```yaml
   search:
     formats:
       - html
       - json
   ```

3. In LocalBase, open **Settings**, then **Web search**, enter the address, such as `http://127.0.0.1:8080`, and choose **Save**. Saving searches for "wikipedia", and shows the first results or what is wrong. **Test** does that without saving.

From a terminal, `local-base configure --web-search http://127.0.0.1:8080` saves the address without testing it, and `--web-search ""` turns search off. `local-base web-search set --service searxng --address http://127.0.0.1:8080` tests it first. Over the API it is [`/_localbase/web-search`](api-reference.md).

Setting it up needs `system:manage`. Searching needs `web:search`. The first time someone who manages access (`access:manage`) saves the address, roles that are older than web search and hold every permission from before it get it too, and the page names them. Give it to other roles in Admin.

**If no role may search yet,** saving says so and what to do. You can only give a role what you may do yourself, so when nobody in Admin can, run this on the computer that runs LocalBase, with your role's name:

```sh
local-base access policy grant admin --permissions web:search
```

A role made by an older version may lack other permissions too. See [roles from an older version](authentication.md#roles-from-an-older-version).

### SearXNG's own settings

**Settings** links to SearXNG's own page, whose preferences list its engines. What holds for everyone is in its `settings.yml`. LocalBase never reads or changes that file.

| How it was installed | Where the file usually is |
| --- | --- |
| Docker, as above | `searxng/settings.yml` in the folder you were in. Inside the container it is `/etc/searxng/settings.yml` |
| Its installation script, on Linux | `/etc/searxng/settings.yml` |
| Elsewhere | Where the variable `SEARXNG_SETTINGS_PATH` says |

| Lines | What they do |
| --- | --- |
| `search.formats` | Must list `json` |
| `engines` | Which engines get the words, and how much each counts. See [enough search engines](#give-it-enough-search-engines) |
| `server.limiter` | Refuses who asks too often. Off is fine when only you can reach it |
| `general.contact_url` | Wikipedia's engine needs it, and sees it |

### Use another search service

Under **Settings**, **Web search**, choose the service. Some are filled in already, and you add only the key that you get from them:

| Service | What its public documents say, read at the end of 2026 |
| --- | --- |
| [Kagi](https://kagi.com/privacy/api) | You may send results to a model that answers your questions. You may not store them "beyond the transient caching needed to operate your application", nor make "a persistent copy" of them |
| [Marginalia](https://about.marginalia-search.com/article/api/) | Results you get with a non-commercial key, free or paid, are under CC-BY-NC-SA 4.0: not for commercial use, and whoever passes them on must name the source and keep the license. A commercial key has neither limit. The key `public` is for trying it, and is often refused |

**Saved chats may not fit such terms.** A saved chat keeps the titles, addresses and short texts of what was found for as long as you keep the chat, and so does a backup of it. A research keeps them for up to a day, and its report for as long as its chat. LocalBase doesn't know a service's terms and doesn't delete anything because of them. Read them, and decide whether you may save such chats.

LocalBase has been tried with SearXNG, not with these two: it goes by their documents.

For any other, choose **Another search service**:

1. Enter the address it takes searches at. Fixed fields can be part of it, such as `?count=20`.
2. Enter its key, if it needs one.
3. Choose **Test**. LocalBase searches once, works out where the results are and shows the first three.
4. If that isn't right, open **How it asks and answers** and correct it. Its documents have the names.

| Field | What it means |
| --- | --- |
| How the words are sent | In the address (`GET`), or in the body as JSON or as a form (`POST`) |
| Field for the words | Often `q` or `query` |
| Where the key goes | In a header or a field. A header without a name is `Authorization: Bearer …` |
| List of results | The names that lead to it, joined by dots, such as `web.results`. A dot alone means the answer is the list |
| A result's address, title, short text | The names of those fields, such as `url`. Title and text may be missing |

From a terminal, with the key in a variable:

```sh
local-base web-search set --service kagi --key-env KAGI_KEY
local-base web-search set --service other --address https://search.example/api --key-env SEARCH_KEY
local-base web-search show
```

`set` tests before it saves, `test` doesn't save, and `off` turns web search off. Options you leave out stay as they are, so to go back to SearXNG, add `--service searxng`.

**The key** is [encrypted](secrets.md), never shown again, and goes only to the address you saved it with. Another address asks for it again. So that nobody on the way can read it, the address must start with `https://`, unless it is on this computer or your own network. Turning web search off deletes it. If the service can take the key in a header, don't put it in a field or in the address: a field sent in the address can end up in logs on the way, and a key inside the address isn't treated as a secret here.

**Searches cost money** at most of these services. **Searches a day, at most** stops Chat and research together at that number, 100 unless you change it. 0 is no limit, and an empty box leaves it as it was. **The limit is for everyone together,** so one person can use up the day for all. It counts tests and searches that fail too, and begins again at midnight UTC. One research uses up to 12, and its plan says how many are left.

**Another service gets plain words.** When research asks for news or science, only SearXNG is told so.

## Use it

Choose the globe in a chat's message box and turn on **Search the web in this chat**. It is off in new chats unless you choose **Start new chats with this on**. The model must be able to use tools: the model list says which can. For a model you added, LocalBase reads this from the chat template in its file, and asks the engine when the model first runs. Until it is known, the list says so and the model may try.

- **Search by itself:** the model searches when it needs to, and you see the words it used.
- **Ask me first:** you see the words before they leave, and can change them or say no. This covers only searches. The model then opens results, and links in those pages, without asking.

A line above the answer says what was done, such as "Searched 2 times, read 3 pages". Open it to see each step and what it found.

**If the model tries to search while search is off,** the reply says so and offers to turn on web search and try again. The button says so when it will ask you before each search, which it does unless your other chats search by themselves. A model can write its request into the answer as text. LocalBase never runs such text. It shows what the model tried, and the text itself when you open that line. The same button appears when you plainly ask for a web search, in English, in a chat that has it off.

Numbers in the answer lead to its sources, listed below it. A source shows where the model looked. It doesn't prove that the answer is right, so open the ones that matter.

**From one page to the next.** Each page the model reads comes with up to 8 of its links, those that have most to do with your question, and more when the page is mostly a list of links. The model can open one, which brings its own links, and so on. A page reached that way counts as a source like any other, and its step says which site linked to it. Links it was offered and didn't open aren't shown.

For one reply, the model can search 5 times and read 6 pages, and only pages that its searches found or that a page it read links to. It doesn't read a page whose site forbids it in `robots.txt`.

**Many sites refuse automated reading,** large encyclopedias and question sites among them. The reply then says that it couldn't read the page, and the answer may rest on the few words the search result had. Open the source to check it.

Turning the switch off during a reply ends its searching.

## Research a question

For a question that one search doesn't settle, choose the globe, then **Research my next message**, and send the question. It uses the chat's model, which doesn't need to be able to use tools, and the same permission, `web:search`.

1. **It makes a plan** of up to 6 smaller questions. Change, add or remove them, then choose **Start research**. Under each are the first words it will search for. The model writes them after it sees the end of the chat, so look whether they say something you don't want to send. A question you change is searched for as you wrote it. Nothing is searched for before you start.
2. **It searches, reads and takes notes.** From each page the model keeps short claims with the words that support them. LocalBase drops a note whose words aren't on the page. A page about something else of the same name gives no notes.
3. **It looks for what is missing,** and searches again for that or follows links in the pages, up to 4 rounds.
4. **It writes a report:** the answer and how sure it is, the findings, what they come to together, where sources disagree, and what it couldn't find. Each part is then checked against the notes, and corrected.

You see what it is doing. **Finish now** writes the report from what it has. **Stop** ends it and keeps what it found, which you can then have written up or delete. It goes on when you close the page, and the report is there when you come back. It sees only the words of your question and the end of the chat, not attached files. You can use other chats meanwhile, though their replies are slower, because they share the model. With another model, LocalBase changes models for each message and then back, which takes longer, and a message that waits over a minute for its turn is refused. Two people who research with different models slow each other down the same way, all the time.

**You approve the plan and its first searches, not each later one.** What it finds decides what it searches for next, also in a chat that is set to "Ask me first".

| For one research | At most |
| --- | --- |
| Searches sent | 12, or what is left of the [day's limit](#use-another-search-service), at least 20 seconds apart. One that is refused and sent again counts again |
| Pages read | 24, and 4 from one site |
| Searching and reading | 20 minutes |
| All of it, after you start it | 35 minutes |
| At one time | One for each person |

How long it takes depends on the model and the computer. On a busy one it often reaches the time for reading, and writes up what it has by then.

**Check what matters.** A number in the report leads to a page that was read, and a sentence with a figure that isn't in the notes it cites is left out. It may say a figure of your question again beside one of theirs. But a small model can misunderstand a page, choose poor sources or miss the best one. Pages that refuse automated reading, and PDFs, aren't read or cited. The report says "sure" only when its answer names several sites that don't repeat each other.

### Give it enough search engines

Search engines refuse programs that ask often, and some refuse every one. Research then waits, reads what it has found meanwhile, and tries again for up to 8 minutes. If they still refuse, the report says what wasn't searched for. The same refusals stop ordinary searches, so a SearXNG with one or two engines isn't enough for research.

In a trial at the end of 2026, with a new SearXNG and at least 20 seconds between searches:

| Engines | What happened |
| --- | --- |
| Bing, Bing News, Mwmbl | Answered every time. Bing's results are often beside the point, and its news results were the most useful |
| OpenAlex, Crossref, arXiv, PubMed, Semantic Scholar | Answered every time, for `science`. Many of the papers they name can't be read by a program |
| Brave, Qwant, Yep | Refused or failed from the first search |
| Mojeek, Startpage | SearXNG leaves them off, because they ask for a CAPTCHA |
| Marginalia | Needs a key |
| Wikipedia, Wikidata | Not tried. SearXNG runs them only when you set `contact_url` under `general`, and sends that address with each request |

Which engines refuse changes from week to week, and depends on your address and how often you search.

**Give the better engines more weight.** With equal weights, Bing's general results pushed better ones out: a question about heat pumps found the film *Heat*. Mwmbl gave most of the list. With these weights in SearXNG's `settings.yml`, the first 8 results were all on the subject, and the weaker engines still fill in when a better one refuses:

```yaml
use_default_settings: true
engines:
  - name: duckduckgo
    disabled: false
    weight: 4
  - name: google cse
    disabled: false
    weight: 4
  - name: bing
    disabled: false
    weight: 0.2
  - name: mwmbl
    disabled: false
    weight: 0.3
```

Restart SearXNG after a change.

Research also asks your SearXNG's `news` engines when a question is about something recent, and its `science` engines when it is about what studies found. SearXNG has some of both on by default, such as Reuters, Brave News, Wikinews, Europe PMC, OpenAIRE and PDBe. If it has none, only the general ones are asked.

**Whoever runs SearXNG decides which engines get the search words.** LocalBase doesn't change its settings. To keep the words from an engine, set `disabled: true` for it there.

## What leaves this computer

| Who | Gets |
| --- | --- |
| Your SearXNG | The search words, up to 200 characters each time, and the address of the computer LocalBase runs on |
| The search engines SearXNG asks, which whoever runs it chooses. Research may also ask its `news` and `science` engines | The search words, and SearXNG's address |
| Another search service, if you chose one | The search words, the address of the computer LocalBase runs on, and your key. **The key ties every search, whoever made it, to your account there** |
| Each site a page is read from | The page's address, and the address of the computer LocalBase runs on |

To choose a page's links, your browser sends LocalBase the last search words and up to 300 characters of your question. They go no further and aren't kept. But **a site can learn a little from which of its links is opened**, since that depends on what you asked.

LocalBase makes these requests, not your browser, with no cookies, referrer or account, and without its name. The chat itself isn't sent, but the model writes the search words, so **they can repeat something you said**. Use "Ask me first" in a chat where that matters.

**Research** sends more: up to 12 searches, counting those sent again after a refusal, whose words come from your question, the last messages of the chat and the pages it reads.

Searches aren't logged or exported, and aren't in the usage figures. With a limit a day, LocalBase keeps how many were sent that day, and nothing else of them. The words can be in the [run file](privacy.md#what-is-stored-and-where) that holds a reply while it is made, for up to 30 minutes after. A research is kept in [a file of its own](privacy.md#what-is-stored-and-where), for up to a day after it ends. A saved chat holds its searches and sources as it holds its messages.

**A web page can try to mislead the model.** LocalBase limits what a page can make it do, but not what the model believes. See the [threat model](internals/threat-model.md#web-search).

## If it doesn't work

| What it says or shows | What to do |
| --- | --- |
| A research found nothing usable | The sites may refuse automated reading. Look at what it has done, and ask in other words |
| Web search was turned off, or you may no longer do research | Whoever runs this LocalBase changed that while it went. No more is searched or read. What was found can still be written up if you may still use research |
| Searches were refused | Wait an hour or so, and turn on [more engines](#give-it-enough-search-engines). Ordinary searches are refused too meanwhile |
| Your other research must end first | One at a time for each person. Chat offers one whose chat is gone when you open a chat |
| The service doesn't answer in JSON | Add `json` to `search.formats`, as above |
| It refuses the key | Check the key, and under **How it asks and answers** where it goes |
| No list of web addresses was found | Look at the address first. Then say where the results are |
| The saved settings can't be read | Enter the service again, with its key, and save |
| The service was changed or turned off meanwhile | Someone else saved it during your test. Reload the page to see what is saved now, or run `local-base web-search show`. Then save again |
| It works, but titles or texts are missing | Under **How it asks and answers**, say which fields hold them |
| No public web page was found | Look at where the results and their addresses are |
| As many searches as it may today | Wait until midnight UTC, or raise the limit in Settings |
| The service can't be reached | Check that SearXNG runs, and the address. From another computer or a container, `127.0.0.1` means that one |
| The service is busy, or refuses for now | Wait a little. If it goes on, look at SearXNG's `limiter` setting |
| Nothing found, time after time | The engines may be refusing your SearXNG. Its own page says which |
| The model tried to search, but wrote the request as text | Choose **Try again**. If it goes on, choose another model that uses tools |
| The model says it can't search | Choose the globe. It says whether search is off in this chat, isn't set up, isn't allowed for you, or needs another model, and what to do |
