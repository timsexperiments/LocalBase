# Documents in Chat and Search

You can attach PDFs and Word, Excel and PowerPoint files in Chat, and search them in Studio's Search. They are read in your browser, and only their text goes to your LocalBase.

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

Pictures aren't read in any of them, nor are the words in charts and diagrams.

**Raised text and equations:** a 10 with a raised 6 is read as `10^(6)`, so that it can't be taken for 106, and lowered text as `log_(2)`. Ordinals such as 1st and formulas such as H2O stay as they are. Equations made only of fractions and powers are read as `(3)/(4)` and `10^(6)`. Any other equation is replaced by `[equation left out]`, and LocalBase says so.

## Limits

A document can be up to 50 MiB, with 2,000 pages, sheets or slides. Chat takes up to 128 KiB of text from one file. When there is more, the file isn't attached, and LocalBase says how much of it would have fitted. Search takes up to 8 MiB of text and searches the first 2,000 passages.

Protected PDFs ask for their password. A protected Office file can't be opened: save a copy without the password.
