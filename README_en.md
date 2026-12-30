<p align="center"><img src="./assets/paperhub-mascot.webp" width="180" height="180" alt="logo" /></p>
<h1 align="center">dsh-paperhub</h1>
<p align="center">An AI-powered literature library and reader for DeepSeek Harness</p>
<p align="center">
  <a href="#library">Library</a> ·
  <a href="#built-in-reader">Built-in reader</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#model-selection">Model selection</a> ·
  <a href="#development">Development</a> ·
  <a href="./README.md">简体中文</a>
</p>

<div align="center">

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/yuigahamahawk/dsh-paperhub)

</div>

Keep papers and ebooks in one library. Read each paragraph alongside its translation, jump from figures and key findings to the original text, and annotate, ask questions, or export as you read.

## Library

- **Import in batches.** Choose multiple PDFs or EPUBs, a folder, or a ZIP archive. Drop files into a library folder to file them there.
- **Import from a link.** Paste a public PDF link or an arXiv paper page into the import dialog. If a download times out, the batch continues. You can also download the file in your browser and import it locally.
- **Sync with Zotero in one click.** Connect Zotero in Settings, then choose **Zotero sync** in the library to import PDF attachments.

![Batch import, link import, and Zotero sync](docs/media/import.gif)

## Built-in reader

### AI-assisted reflow

Turn PDFs with multiple columns, wide figures, or equations into a continuous reading view. Browse chapters in the sidebar or switch between figures and callouts. Jump from a thumbnail to the original PDF, or refine inline formulas one paragraph at a time. Search results show the original page range when a match crosses a restored page break.

![Reflowing a complex PDF and checking the original](docs/media/layout.gif)

### Paragraph-by-paragraph translation

Choose a target language in the toolbar and translate the entire document in one click. Each finished translation appears beneath its source paragraph as soon as it is ready. Automatic translation starts with the paragraphs on screen and continues through the rest of the document in the background.

![One-click translation and bilingual reading](docs/media/translate.gif)

### Reading highlights and mind map

Generate an overview of a paper's background, aims, methods, results, and limitations from the **Key points** tab. Browse the cards or open the **Mind map** to see the paper's structure. Select a card or a node to jump to its supporting passage.

![An interactive mind map linked to the original text](docs/media/study-map.png)

### AI reading assistant

Select text, a figure or table, or a key point, then choose **Ask** to attach it to your question in the **AI assistant**. Switch models at the top of the assistant. Models that accept images can use the selected figure together with its caption.

Choose **Whole document** or **Current section** as the search scope. PaperHub selects passages locally using your question, reading position, and earlier discussion. Cached translations can help match keywords. Ask a follow-up or name a page, figure, or table. Long documents are sampled. Click a reference such as **[P12]** to check the source. Models can miss references or misread a passage.

Scroll up to pause automatic scrolling and click the down arrow to return to the latest message. Copy, regenerate, or bookmark an answer using the buttons below it. Bookmarks appear under **Marks → AI notes**. You can edit them and export them with your reading notes. Clearing the conversation keeps your bookmarks.

![Asking the AI assistant about text or a figure](docs/media/assistant.gif)

### Annotations and export

Highlight selected text or attach a note, then use the sidebar to return to the passage and edit the note. With translations visible, **More → Export full text** writes the original paragraphs and their available translations to Markdown in reading order. Before exporting an AI summary, choose **Summarize** in the assistant. Ordinary chat replies stay out of the summary. Bookmark any replies you want to include in your reading notes.

### Personalize the reading view

The reader keeps your place as you adjust type size, line spacing and column width. **Auto** paper follows the reading theme. Choose Paper, Sepia, Green or Night to change the tabs, toolbar, text, table of contents and AI assistant together. Original PDF pages and figures keep their colors. The library follows the DSH theme.

![Customizing paper color, typography, and layout](docs/media/appearance.gif)

### Local cache

Reflowed layouts, translations, and reading highlights are saved locally. Reopening a document reuses available results and avoids repeat model calls for the same content. The mind map uses the saved highlights.

## Quick start

After installing [DeepSeek Harness Desktop](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/desktop), open **Plugins → Add plugin** from the sidebar and paste the package spec below to install the latest stable release.

```text
@yuigahamahawk/dsh-paperhub@latest
```

You can also download the [latest stable package from GitHub](https://github.com/YuigahamaHawk/dsh-paperhub/releases/latest/download/dsh-paperhub.tgz).

Confirm that **dsh-paperhub** is enabled on the **Plugins** page, then open **Library** from the sidebar and choose **Import** to add your first PDF or EPUB. After opening a PDF, use **Reflow / Original** to switch views. Select the translation button in the toolbar to start bilingual reading.

## Model selection

### Choose your models

Open **Settings → AI Models** to use the models available in DSH or add an OpenAI-compatible provider. By default, PaperHub follows the current DSH model. **DeepSeek Account** usage is attributed to that account. Other providers apply their own quotas or billing. Choose the translation engine and vision model independently in **AI Models**, and switch the Q&A model at the top of the AI assistant.

### Run MinerU locally

Start with the **Basic tier and its small ONNX models** for local layout analysis, OCR, tables, and formulas. This route runs on your machine without a remote model call. On Windows, create an isolated Python 3.12 environment with uv and download the models in advance. [Install uv](https://docs.astral.sh/uv/getting-started/installation/) · [MinerU tiers and runtimes](https://opendatalab.github.io/MinerU/usage/tiers/)

```powershell
uv venv --python 3.12 .venv
uv pip install --python .\.venv\Scripts\python.exe "mineru==4.1.7"
.\.venv\Scripts\mineru-kit.exe models download --tier basic --small-backend onnx --source modelscope
(Resolve-Path .\.venv\Scripts\python.exe).Path
```

In reader settings, open **Document parsing** and select **Local MinerU** and **Basic**. Paste the Python path printed by the last command and run the local environment check. For the Standard tier, download the models listed for that tier in the MinerU guide.

### Use a free translation engine

Open **AI Models → Translation engine** in reader settings to choose a machine translation service.

- **MyMemory** works without an API key. Choose the source language and translate within the anonymous allowance of 5,000 characters per day. MyMemory stores submitted text. [Usage limits](https://mymemory.translated.net/doc/usagelimits.php) · [Terms](https://mymemory.translated.net/terms-and-conditions)
- **LibreTranslate** can be self-hosted. Start your instance and enter its server URL. The local default is `http://127.0.0.1:5000`. The languages available depend on the language packages installed on that instance. [Setup](https://docs.libretranslate.com/guides/installation/) · [Supported languages](https://docs.libretranslate.com/guides/supported_languages/)

### Use WorkBuddy credits

Install and enable **[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)** from **Add plugin** in DSH. Switch the current DSH model to WorkBuddy and select **DSH current model** in PaperHub. The connector, maintained by **dingminhua**, manages sign-in. Check your WorkBuddy account for actual charges.

If authentication fails, check your sign-in in the connector. After three consecutive authentication failures, PaperHub pauses new requests to that provider and keeps completed results. Once access is restored, choose **More → Retry layout** or **Resume translation**. Retrying a single passage leaves the document queue paused.

**More → Retry layout** shows how many pages will be processed. It skips completed pages and pages with uncertain figure or table captions. Open **Caption review** to see which pages retained readable content and which show the original PDF. You can check the original or reprocess just the pages awaiting review.

If the vision model returns invalid layout data, select **Retry this page** below the original page and confirm. Only that page is sent for visual layout. The model may charge for processing it and checking paragraph boundaries with adjacent pages.

**Rebuild entire document** bypasses the cache and processes every page. Both rebuilding the document and reprocessing pages awaiting review require confirmation and may use additional credits with an online model.

## Development

Install Node.js 24 LTS. Clone the repository, use `npm ci` to install the dependencies from the lockfile, then build and run the tests.

```sh
git clone https://github.com/YuigahamaHawk/dsh-paperhub.git
cd dsh-paperhub
npm ci
npm run build
npm test
```

Open DSH Desktop once to initialize its desktop profile, then quit it completely. Make sure `dsh` is on your PATH, then run the command for your system from the checkout. [DSH plugin installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md#install-into-a-profile)

macOS (zsh)

```sh
dsh plugin --profile desktop add "link:$PWD"
```

Windows (PowerShell)

```powershell
$source = (Get-Location).Path.Replace('\', '/')
dsh plugin --profile desktop add "link:$source"
```

Open DSH again and select **Library** from the sidebar. After changing the source, run `npm run build` and restart DSH to load the local build.

Issues and pull requests are welcome. For document-specific bugs, include the DSH version, the parsing engine, and a minimal PDF or EPUB you can share publicly. [Architecture and development notes](AGENTS.md)

## License

dsh-paperhub is released under the [MIT License](LICENSE). Bundled components such as PDF.js, KaTeX, and fonts retain their own copyright and license notices. [Third-party notices](assets/licenses/README.md)
