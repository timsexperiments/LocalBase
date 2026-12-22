# UI components

Shared pieces of the web interface. Everything is under `effect/assets/web/`: styles in `css/input.css`, colors and sizes in `css/theme.css`, shared templates in `templates/layout.html` and `templates/parts.html`. Reuse one of these before you write another.

After changing a style or a class, run `make css` and commit `static/app.css`. The oldest browser it must work in is Chrome 114.

## Identity

| Component | Where |
| --- | --- |
| Mark (`mark`) | `layout.html`, with files in `static/brand/` |
| Memory strip (`memory-strip`, `.strip`) | Studio, Models, Get models |
| Memory gauge (`gauge`, `memory-legend`) | The strip, Running now |

The mark is always the same shape, in one color or with its lamp, at 16 px or larger and never on a busy picture.

## Shell

| Component | Where |
| --- | --- |
| Sidebar, `.nav-item` | 1024 px and wider |
| Tab bar, `.tabbar`, `.tab`, and the More sheet | Narrower than 1024 px |
| Run pill, `.run-pill` | Every page, while something is generating |
| Page title and lead, `.page-title`, `.page-lead` | Every page |

## Controls

| Component | Where |
| --- | --- |
| Buttons, `.btn`, `.btn-primary`, `.btn-quiet`, `.icon-btn` | Everywhere |
| Chips, `.chip`, `.lab-chip` | Docks, filters |
| Inputs, `.input` | Forms |
| Segmented, `.segmented`, `.decide-types` | Models, Admin, Decisions |
| Sheets, `.sheet`, `sheet-head`, `confirm` | Everywhere |
| Composer, `.composer-box`, `.lab-dock`, `lab-field` | Chat, Studio |

## Lists and content

| Component | Where |
| --- | --- |
| Grouped lists, `.list-group`, `.list-row`, `.list-label` | Settings, More, Models |
| Model rows, `model-row`, `.model-avatar` | Models, Running now |
| Cards, `.card` | Details, Running now |
| Pills and badges, `.pill`, `.badge` | Models, Running now |
| Notices, `.notice` | Everywhere |
| Empty states, `empty-state`, `.lab-empty` | Voices, Admin, Running now, Studio |
| Skeleton, `.skeleton` | Trays |

## Studio

| Component | Where |
| --- | --- |
| Landing, `.studio-card`, `.studio-tile`, `tool-icon` | Studio |
| Picture gallery, viewer and editing, `.image-*`, `.viewer`, `.image-source` | Image |
| Waveform, `.speech-*` | Speech |
| Recording panel and transcript, `.transcribe-*`, `.transcript-*` | Transcribe |
| Results and batches, `.decide-*` | Decisions |

Text in the interface doesn't name particular models.
