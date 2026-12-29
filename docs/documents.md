# Documents and recordings in Chat and Search

You can attach PDFs and Word, Excel and PowerPoint files in Chat, and search them in Studio's Search. They are read in your browser, and only their text goes to your LocalBase, with one exception: the [scanned pages](#scanned-pages) of a PDF in Chat. Chat also takes [recordings](#recordings).

| Kind | Files | What marks a place |
| --- | --- | --- |
| PDF | `.pdf` | The page |
| Word | `.docx`, `.docm` | Nothing: a Word file doesn't say where its pages break |
| Excel | `.xlsx`, `.xlsm` | The sheet, with Excel's column letters and row numbers |
| PowerPoint | `.pptx`, `.pptm` | The slide |

Macros are ignored. For the older `.doc`, `.xls` and `.ppt`, open the file in Office and save it as the new kind. OpenDocument files aren't supported.

## What is read

**Word:** headings, lists, tables, the text of links, footnotes, endnotes, text boxes and comments. The tick boxes and drop-down lists of old forms are read as ☒ or ☐ and the chosen entry. Headers and footers come once, at the end. The number Word puts for the page is taken out of them, but not what is typed beside it, so "Page of" can stay behind. Tracked changes are read as if you had accepted them all. Hidden text is left out. Text that is struck through is read like any other.

**Excel:** every sheet in order, as a table of the cells that hold something. Formulas are read as the results that were saved with them. If a file has none, as some programs leave them out, the formula itself is read and LocalBase says so. Dates are written as 2026-05-14, times with the fractions of a second their format shows, percentages with their sign, and codes such as 01234 with their zeros. Other number formats, such as currencies, aren't applied: you get the number itself. Hidden rows, columns and sheets are read too, and LocalBase names the hidden sheets. Notes and comments on cells, and text in shapes, aren't read.

**PowerPoint:** each slide's title, text and tables, and the speaker notes. Hidden slides are read too, and LocalBase names them. Slide numbers, dates, footers and comments are left out.

Pictures aren't read in any of these three, nor are the words in charts and diagrams.

**Raised text and equations:** a 10 with a raised 6 is read as `10^(6)`, so that it can't be taken for 106, and lowered text as `log_(2)`. Ordinals such as 1st and formulas such as H2O stay as they are. Equations made only of fractions and powers are read as `(3)/(4)` and `10^(6)`. Any other equation is replaced by `[equation left out]`, and LocalBase says so.

## Scanned pages

A scan is a picture of a page, without its words. In Chat, a model that sees pictures can write them out. Choose one for the chat before you attach the PDF: Chat's model list says which models read images. If the chat's model can't, LocalBase names one of yours that can, or one to get.

Your browser draws each scanned page and sends the picture to the chat's model on your LocalBase. The text that comes back is attached in place of the picture, so later questions are as quick as with any other file, and the chat can go on with a model that doesn't see.

**Check what matters in the file itself.** A model can get words wrong, and above all numbers, and what it writes looks just as sure when it is wrong. The attachment is named "(read from a scan)", and each such page is marked for the model that answers you.

- **What counts as a scan:** a page without text, or with only a stamp or a page number (under 100 characters) on a picture that takes up more than half of it. Both its own text and what the model read are attached. A scan that already carries its words, as many scanning programs add them, isn't read again.
- **Other pages with a large picture**, such as slides with a background, or a scan with much typed on it, aren't sent to the model. Their own text is attached, and LocalBase says that they also hold a picture whose words weren't read. "Large" is a quarter of the page or more. A smaller picture isn't mentioned.
- **Up to 10 scanned pages** are read from one file, and the rest are named. For more, make a smaller PDF of the pages you need. A page takes from a few seconds to a minute, depending on your computer, and is stopped after five minutes. Cancel ends it at any time.
- **If the model fails on a page**, the pages it has read are kept. The rest are named, with the reason. To try again, remove the file and attach it once more.
- **Search doesn't read scans.** It says which pages have no text, and which also hold a large picture.

## Recordings

Attach a recording in Chat and ask about it: what was decided, who is to do what, or what was said about the price, and when. The transcription model you have installed writes it out once, when you attach it, and the chat's model gets the text. This works with every chat model.

Your browser takes the sound out of the file and sends it to your LocalBase in parts of up to a minute. Only the text is kept with the chat. The attachment is marked as a transcript, for you and for the model that answers.

- **Times:** each line begins with the time it was said at, such as [12:40], about every 15 seconds and after most pauses. Ask for the time to find the place in the recording. Beside a pause, a time can be a few seconds early, and now and then about ten. LocalBase doesn't play the recording.
- **Only words are written out.** Tone, music and other sounds are not, nor who is speaking: the model can only tell that from what is said.
- **Check what matters in the recording itself.** A transcription model can get words, names and numbers wrong. A larger one makes fewer mistakes. When something is said again and again, as in a chorus, any of them can miscount it or leave out what is said in between.
- **Where it is uncertain:** around long pauses, LocalBase has a part written out twice to get the times right. If words are then missing, it keeps the fuller version, and marks that part with its time, in the text and in a note.
- **Without speech** there is nothing to attach, and LocalBase says so. A minute or more without speech is marked in the text and named. Very quiet speech can be missed.
- **If the model fails on the way**, LocalBase tries that part once more if the reason may pass, such as a full queue. Otherwise what it has written is kept, and LocalBase says from where the rest is missing. Cancel ends it at any time.

| | Chrome | Safari |
| --- | --- | --- |
| `.mp3`, `.m4a`, `.aac`, `.wav`, `.flac`, `.ogg`, `.opus`, `.webm` | Yes | Yes |
| The sound of a video: `.mp4` | Yes | Yes |
| `.mov` | Yes | No |

Firefox hasn't been tried. A browser that can't read a file says so, and that file isn't attached.

A recording can be up to 90 minutes and 500 MiB. A few files don't tell the browser how long they are, such as `.aac` in Safari, and of an `.mp3` or `.aac` it may only guess it. If the length is unknown, or the guess is over 90 minutes, the file can be up to 20 MiB. How much of it fits depends on the chat's model: a context of 32,768 tokens has room for a bit over an hour of steady talk, and one of 8,192 for about 13 minutes. LocalBase says so before it starts. What fits is attached, and the rest is named.

On an M4 Max, Whisper Large V3 Turbo (compact) writes out an hour in about three minutes, and Whisper Base in under one. With many pauses it takes up to twice as long. A browser unpacks the whole file first. In Chrome that takes 3 GB of memory for an hour in mono, and 5 GB in stereo, for a few seconds. A phone or a small computer may not have that, so use shorter pieces there.

## Limits

Choose up to four files at once. If one can't be read, the others are still attached, and LocalBase names it with the reason.

A document can be up to 50 MiB, with 2,000 pages, sheets or slides. Chat takes up to 128 KiB of text from one file. When there is more, the file isn't attached, and LocalBase says how much of it would have fitted. Search takes up to 8 MiB of text and searches the first 2,000 passages.

Protected PDFs ask for their password. A protected Office file can't be opened: save a copy without the password.
