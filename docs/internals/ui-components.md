# UI components

Shared pieces of the web interface. Everything is under `assets/web/`: styles in `css/input.css`, colors and sizes in `css/theme.css`, shared templates in `templates/layout.html` and `templates/parts.html`. Reuse one of these before you write another.

After changing a style or a class, run `make css` and commit `static/app.css`. The oldest browser it must work in is Chrome 114.

## Identity

| Component | Where |
| --- | --- |
| Mark (`mark`) | `layout.html`, with files in `static/brand/` |
| Memory strip (`memory-strip`, `.strip`) | Studio, Models, Get models, and Chat, where on a phone it is one line until there is something to say |
| Memory gauge (`gauge`, `memory-legend`) | The strip, Running now |

The mark is always the same shape, in one color or with its lamp, at 16 px or larger and never on a busy picture.

## Shell

| Component | Where |
| --- | --- |
| Sidebar, `.nav-item` | 768 px and wider, icons only below 1100 px. A page adds to it with `sidebar-top` and `sidebar-extra`, as Chat does |
| Find and the shortcuts, `.finder`, `.shortcuts` | Every page, from `[data-open-finder]`, Cmd+K or Ctrl+K, and "?". `finder.js` loads when asked for |
| Tab bar, `.tabbar`, `.tab`, and the More sheet | Narrower than 768 px |
| Run pill, `.run-pill` | Every page, while something is generating |
| Page title and lead, `.page-title`, `.page-lead` | Every page |
| Title with the way back, `page-head` | Studio tools, a model, Import, Backends |
| One narrow column, `.page-narrow` (the strip follows it) | Settings, Usage, Connect, error pages |

## Controls

| Component | Where |
| --- | --- |
| Buttons, `.btn`, `.btn-primary`, `.btn-quiet`, `.btn-danger`, `.icon-btn` | Everywhere |
| What can be done with a message, `.message-actions`, and its versions, `.versions` | Chat |
| Links in text, `.text-link` | Everywhere |
| Chips, `.chip`, `.lab-chip` | Docks, filters |
| Inputs, `.input`, their names, `.field-label`, and boxes and radios, `.tick` | Forms |
| Segmented, `.segmented`, `.decide-types` | Models, Admin, Decisions |
| Sheets, `.sheet`, `sheet-head`, `confirm` | Everywhere |
| A document's password, `document-password.js` | Chat, Search |
| Web search: its sheet, and the question before a search, `chat-web-view.js` | Chat |
| A person's own tools: their sheet, and the question before a call, `chat-own-view.js` | Chat |
| Composer, `.composer-box`, `.lab-dock`, `lab-field` | Chat, Studio |

## Lists and content

| Component | Where |
| --- | --- |
| Grouped lists, `.list-group`, `.list-row`, `.list-label` | Settings, More, Models |
| Model rows, `model-row`, `.model-avatar` | Models, Running now |
| Titled cards, `.group-card`, `.group-title` | Details, Admin, Usage, Connect, Import, Backends |
| Other cards, `.card` | Get models, chat notices |
| Disclosures, `.disclosure` | Everywhere |
| Progress, `.progress-bar` | First run, Import, Speech |
| Catalog rows and their action, `catalog-row`, `catalog-action`, `fit-words` | Get models, a model that isn't installed |
| Pills and badges, `.pill`, `.badge` | Models, Running now |
| Notices, `.notice` | Everywhere |
| Empty states, `empty-state`, `.lab-empty` | Voices, Admin, Running now, Studio |
| What a reply did, `.step`, `chat-steps.js`: a row for each search, page, tool, picture or clip, and one line for several | Chat |
| The note on a tool a model asked for in vain, `chat-reply.js` | Chat |
| The note on a reply that ran out of room, and its Continue, `chat-reply.js` | Chat |
| Numbered links and sources, `chat-web-view.js` | Chat |
| Skeleton, `.skeleton` | Trays |

## Studio

| Component | Where |
| --- | --- |
| Landing, `.studio-card`, `.studio-tile`, `tool-icon` | Studio |
| Picture gallery, viewer and editing, `.image-*`, `.viewer`, `.image-source` | Image |
| Waveform, `.speech-*` | Speech |
| Recording panel, `.transcribe-panel`, `record.js` | Transcribe, My voices |
| Transcript and its line fields, `.transcript-*` | Transcribe |
| Playback speed, `speed` | Transcribe, Speech |
| Preparing a chosen picture, `picture.js` | Image, Video |
| Results and batches, `.decide-*` | Decisions |

A form that htmx posts also has `method="post"`. A click before the scripts are ready would otherwise put its fields, a token among them, into the page's address.

Text in the interface doesn't name particular models.
