# Chapterbound

A browser extension (Chrome, Edge, Brave, and Firefox) that turns web pages and long, multi-chapter web novels into EPUB books. It can translate every chapter into the language you choose using Google Gemini's **free** API tier.

Example: open the chapter list of a Chinese web novel, click the extension, choose English, and you get an English EPUB.

## Install

Download the extension first:
1. On the [GitHub page](https://github.com/SadCosBad/translatedepub), click **Code > Download ZIP**.
2. Unzip it somewhere you'll keep it (for example `Documents`). You get a folder named `translatedepub-main`.

### Chrome / Edge / Brave
1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `translatedepub-main` folder (the one containing `manifest.json`).
4. Pin the 📖 icon to the toolbar. The Settings page opens by itself.

### Firefox
Requires Firefox 140 or newer.
1. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `manifest.json` in the `translatedepub-main` folder.
2. The Settings page opens by itself.
   (Temporary add-ons are removed when Firefox restarts. Your books are kept.)

## Get a free Gemini API key
1. Go to <https://aistudio.google.com/apikey> and click **Create API key** (a free Google account is enough; no billing needed).
2. Paste it in the extension's **Settings**, click **Test key & load models**, then **Save settings**.

Model: the default is `gemini-3.5-flash-lite`, which has the largest free quota for bulk translation. `gemini-3.6-flash` and `gemini-3.8-flash` give better translations but have lower free limits. When the main model hits its daily free limit, the extension moves on to the **fallback models** in order. When they're all used up, it waits for the reset (midnight US Pacific time) and continues by itself if the tab is still open.

Google no longer publishes fixed free-tier numbers. They depend on the model and your account. Check yours at <https://aistudio.google.com/rate-limit> and set **Requests per minute** a little below it. The default is 10. If Google still answers "too many requests", the extension waits the time Google asks for and retries.

> Privacy: on the free tier Google may use what you send to improve its products. Only the chapter text, your glossary and the book's title and description go to Gemini. Your key is stored only in your browser.

## Make a book
Open the novel's page, click the toolbar icon, and choose:

| Button | Use it when |
|---|---|
| **This is a table of contents** | You're on the page that lists all chapters. The extension finds the chapter links. You can pick a range, reverse the order, or paste links yourself. |
| **Start from this chapter** | You're on chapter 1 (or any chapter). It follows the "下一章 / Next chapter" links until the end or the limit you set. |
| **Just this page** | Any article or single page. |

A **New book** page opens with the detected title and author, the chapter list, and a **preview of the first chapter's text**. Pick **Translate to**, then click **Create book & start**.

While it runs:
- Chapters are downloaded and translated in the background. Keep the tab open (it's fine in the background; Chapterbound stops the browser from unloading it to save memory while a book is running). You can **Pause**, close the tab, and come back later from **My books**. Progress is saved after every request.
- Chapters split across several pages (`123.html → 123_2.html`, "下一页") are joined together automatically.
- Long chapters are cut into pieces (≈8,000 characters per request by default). Paragraphs stay in the same order and the pieces are joined back together afterwards.
- A **name glossary** is built as it goes (林动 = Lin Dong, …) and sent with every request so names stay consistent. You can edit it. Your entries always take priority.
- Chapters that fail are marked and retried when you press **Resume** or **Retry failed chapters**.

**Download EPUB** works at any time, so you can start reading the first chapters while the rest is still being translated. Options:
- **Bilingual**: each original paragraph followed by its translation.
- **Include chapters not translated yet**: keeps them in the original language.
- **Chapter range**: e.g. 1–200 for a smaller file.

## Continue a book later
Each book in **My books** keeps a link to the page it was made from. If you made chapters 1–300 and now want 301–500:
1. Click **Add more chapters** next to the book. Chapterbound reads the site's chapter list again, marks what you already have and suggests the range that comes next.
2. Adjust **From / to** if you like and click **Add & start**. The new chapters use the same name, glossary, language and settings. Finished chapters aren't downloaded or translated again.
3. Under **Make EPUB**, choose the newest part (301–500), an earlier part, or the whole book (1–500) in one file.

If the chapter list has moved, change **Chapter list page**, or paste the new links. Books made with **Start from this chapter** continue from the last chapter's "next" link instead. **Just this page** books can't be continued.

To update Chapterbound without losing your books, replace the files in the same folder and press the reload icon on `chrome://extensions`. Don't click **Remove**: that deletes your saved books.

## Qidian (起点中文网) and other paid sites
- Open the book page (e.g. `https://www.qidian.com/book/1042256511/`) and choose **This is a table of contents**. The full chapter list, both free and VIP volumes, is picked up.
- Free chapters download normally. If a site blocks direct downloads, the extension switches to **Render in background tab** by itself.
- **VIP / paid chapters** only show a short preview unless you're logged in and have subscribed. Those chapters are marked **🔒 locked**, aren't translated (so no quota is wasted) and are left out of the EPUB. To get them, log in to the site in this same browser and subscribe, then press **Resume** and they'll be tried again. Some sites scramble paid chapter text with special fonts. If the preview of such a chapter looks like gibberish, that site can't be converted.
- The paragraph-comment counters Qidian shows after each paragraph (段评 numbers) are removed automatically.

## If the text isn't detected
- In the preview, open **Advanced** and give a CSS selector for the chapter text (for example `#content`), then click **Preview again**.
- Some sites build the text with JavaScript or show a "checking your browser" page. Set **Download mode** to **Render in background tab**. It's slower but reads the page like a normal visit.
- Use **Remove lines matching** with a regex to strip a site's watermark lines.
- Raise **Delay between page downloads** if a site blocks you for going too fast.

## Speed
- **Thinking is set to minimal** by default. Translation doesn't need the model to "reason", and skipping that makes each answer come back much sooner.
- **Batched requests:** up to about 8,000 characters or 200 lines each. Free quotas count *requests*, not characters, so several short chapters share one request. Much longer requests are where Gemini tends to skip or repeat lines. Long chapters are split, and parallel workers can translate different parts of the same chapter at once.
- **Compact answers:** Gemini replies in numbered lines (`[12] translated text`) instead of JSON. That means fewer output tokens, no escaping, and an incomplete answer is still usable line by line.
- **Only what failed is asked for again.** Every line of an answer is compared with the original. It counts as untranslated if Gemini sent it back unchanged, or if most of its letters are still in a writing system the target language doesn't use. Good lines are kept. Missing or untranslated ones are asked for again with a different request: first with a reminder and a little more thinking, then in two halves on a fallback model. Text Gemini never translates costs 4 requests, stays in the original language and is quoted in the log. If Gemini merges lines so that its answer no longer lines up with the original, the answer is thrown away. When a model answers "high demand" twice, that one request goes to a fallback model.

## What Gemini is asked
The request (`systemPrompt` and `buildUserText` in `src/lib/gemini.js`) has these parts:
- **Fixed instructions:** role with source and target language, style guide, rules, output format, and a short worked example (Chinese to English only). Your **Extra instructions** from Settings are added at the end.
- **Glossary:** the names and terms that occur in this text.
- **About the book:** its title and description.
- **Previous context:** the few paragraphs just before this text, marked as not to be translated.
- **The text**, one tagged line per paragraph, with chapter titles marked as titles.
- **The request itself, last.** Google recommends putting the instruction after long data.

Temperature isn't set, because Google advises leaving it at the default for Gemini 3 models. Titles with several numbers, such as `483.第479章 四百八十一章：…`, are reduced to the site's chapter number before translation, and the number is checked afterwards.

**Final check.** When a run finishes, Chapterbound looks at the whole book again: failed chapters get one more round, and any chapter title or paragraph still in the original language inside an otherwise translated chapter is sent to Gemini again on its own. Whatever is still untranslated after that is listed in the log ("Final check: …") and the book shows "Done with errors" instead of "Done". When you press **Download EPUB** and something is still untranslated, it tells you which chapters and asks before building. "Posted on / author" lines such as `2019-07-20 作者： …` are removed from the text and never used as a chapter title. Chapters an older version saved in the original language are found and re-translated on the next Resume. A very short chapter (such as an author's note) no longer switches the book to background-tab mode unless the rendered page really has more text, and if three or more chapters were saved in tab mode with exactly the same text (the wrong part of the page), Resume downloads them again and goes back to direct download.

**Nothing holds up the book.** If one request group (a chapter, part of a chapter, or a batch of short chapters) is still not translated after 5 minutes, it is skipped and marked failed, and the run moves on. Skipped and failed chapters are tried once more at the end. **Diagnosis:** after that last try, each chapter that is still failed or partly untranslated gets a likely reason and what to do, written to the log ("Diagnosis, chapters …") and shown when you hover the chapter in the list: the page could not be downloaded, the saved text is the same as another chapter's (not the real chapter), it is a very short author's note, Gemini kept sending the text back untranslated, or Gemini was overloaded. **Retry failed chapters** downloads again the ones whose saved text looks wrong.

**Backup translator.** If Gemini still won't translate a paragraph or title after all that, Chapterbound tries Chrome's built-in translator on just that line (desktop Chrome 138 or newer; it runs on your computer, no key needed). Glossary names are put in first so they match the rest of the book, and the log says which chapters used it. The first time, Chrome may download a small language model; that starts when you click Start or Resume. In Firefox and older Chrome there is no backup, and those lines are listed as before.
- **Adaptive parallelism:** up to 4 requests at once by default (8 max). This is halved whenever Google answers "too many requests" and raised again after a run of successes. The requests-per-minute limit is always respected.

Rough numbers: at 10 requests per minute and about 2–3 chapters per request, that's up to ~1,200 chapters per hour. In practice the daily free request cap is usually the limit, not speed. When the cap is reached, it waits for the reset (or switches to a fallback model) and carries on.

## Security & privacy
- **Per-site access by default.** At install, the only website access Chapterbound gets is Google's Gemini API. The first time you make a book from a site, it asks once for that site and its subdomains (e.g. `*.qidian.com`). If you'd rather not be asked, click **Allow on all sites** on that screen or in **Settings → Website access**. You can revoke either at any time. It does not use the `tabs` permission, so it can't see your browsing history.
- **Page content is treated as untrusted.** Pages are parsed with `DOMParser`, so their scripts never run and nothing is loaded. Only plain text is kept. All text, including Gemini's output, is XML-escaped before it goes into the EPUB, and no HTML from the site is copied in. Links other than http(s) (`javascript:`, `data:`) are ignored. Pages over 15 MB or non-HTML responses are refused.
- **No remote code.** The extension has no third-party libraries, no `eval`, no content scripts and no web-accessible resources. It also uses a strict CSP: `script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`.
- **Your API key** is stored in `storage.local` on this device (it isn't synced) and is only sent to `generativelanguage.googleapis.com` in the `x-goog-api-key` header, never in a URL or the log.
- **What leaves your computer:** chapter text, glossary terms and the book's title and description go to Google Gemini for translation. Page addresses are never sent. Chapter pages are downloaded with your normal cookies for that site, which is what lets subscribed VIP chapters work. On Gemini's free tier, Google may use submitted text to improve its products.
- **Prompt injection:** a page could contain text aimed at the AI. Gemini's answer is only ever used as plain text, so the worst case is a wrong translation, not code running.

## Files
```
manifest.json            MV3 manifest (Chrome + Firefox)
src/background.js        opens Settings on first install
src/popup/               toolbar popup
src/manager/             main app page (new book, progress, settings)
src/lib/extract.js       text / title / next-link / chapter-list detection
src/lib/fetchpage.js     downloading (GBK/Big5 aware) and background-tab rendering
src/lib/gemini.js        Gemini client: prompt, rate limiter, retries, model fallback, chunking, glossary
src/lib/job.js           resumable crawl + translate pipeline, EPUB export
src/lib/continue.js      add more chapters to a saved book
src/lib/epub.js, zip.js  EPUB 3 writer (no external libraries)
src/lib/db.js            IndexedDB storage
src/lib/perms.js         per-site permission requests
```

No build step and no third-party code. Everything is plain JavaScript.
