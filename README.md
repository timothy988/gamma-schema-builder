# Schema Builder — Gamma extension

Generate a concept map from a **PDF** in your Gamma library (the whole file, a
physical page range, or individual highlights) and save it automatically as a
library page. The PDF text, your highlights/notes, and figure captions are passed
to the account's AI model through `ctx.ai`.

The server asks the model for a **JSON graph** (nodes, labeled relations, groups),
validates it, and converts it to Mermaid. The view saves it in the **«Schemi»**
folder: one page per schema, with a collapsible Mermaid block, the graph in the
page properties, and a **My schemas** list for reopening it. Regenerating updates
the same page. Schemas are grouped by their source PDF.

The extension does not modify the PDF or its source pages. It is the companion of
the `study-dashboard` extension.

## Features

- **PDF source**: choose a PDF and use the whole file, a physical page range, or
  that PDF's highlights/notes. The PDFs themselves are Gamma pages; the range uses
  the PDF's physical pages.
- **Whole PDF** and **PDF highlights** also include text (for highlights, the text
  of the selected pages). Extracted text is marked `[physical page N]` and is
  capped at 100,000 characters per generation. Scanned PDFs need Gamma's OCR.
- Collects page-block text, highlights, user notes, MCP comments, and figure
  captions.
- Builds a prompt with depth (1–3), direction (`TB`/`LR`), language, extra
  instructions, and an optional custom system prompt.
- Requests structured JSON (title, groups, nodes, labeled relations, `highlight`)
  and validates it: duplicate concepts are merged, and node counts are capped
  (14/30/40 for depths 1/2/3). Invalid JSON is retried once. Mermaid is generated
  server-side, with warnings returned when needed.
- Saves the page in «Schemi» (or updates an existing one), creating an intro block
  and a collapsible callout block with the diagram; the graph is also stored in
  `properties.gsbSchema`. The schema page's `sourcePageIds` links it to its source
  PDFs. Pages in «Schemi» are excluded from later selections.
- Returns `blocks_used`, `highlights_used`, `figures_used`, `graph`, `stats`, and
  `warnings`.
- **Interface**: PDF search, selection summary, guided AI permission prompt,
  My schemas list, tree preview, and quick copy of Mermaid/block content. A
  three-step wizard (**Selection → Settings → Schema**) keeps the main action
  within reach; from the result, **Preview** opens the rendered diagram in the
  saved page.
- **AI model**: a selector loads all models offered by Gamma (`GET /api/ai/models`)
  and saves the override only for this generator, like Options → Permissions. It
  includes LiteLLM/OpenAI-compatible connections and “Gamma default (per task)”.
- The `flowchart` action remains available from chat with selection arguments
  (`scope`, `page_id`, folders, labels, highlights); the guided UI uses PDFs.

## Interactive map and editing

- **Local map**: horizontal tree with nodes grouped by color, collapsible branches
  (including **Collapse all** / **Expand all**), zoom, panning, **Fit**, relation
  labels, and cross-links. Collapsed-branch state is remembered in the browser.
  Open it from **My schemas → Map** and from a result with **Interactive map**.
- **Editing**: turn on **Edit** and choose a concept on the map or from the
  selector. **Connect** lets you select multiple destinations by clicking nodes
  or checking the searchable list, enter a relation, and connect them in one
  operation. **Concept** edits a label, shows its parent, and can **Detach from
  parent** while keeping the concept and all its descendants. **Links** lists
  incoming and outgoing connections and removes one connection at a time without
  deleting either concept. **Add** adds a child to the selected concept.
  The synthetic map title cannot be used as a concept or connection endpoint.
- **Save changes** updates the graph, statistics, Mermaid callout, and positions
  in `properties.gsbSchema.layout`. It remains available after **Hide editor**.
  **Discard** restores the last saved graph and layout; **Auto arrange** clears
  manual positions in the draft. Changing schemas prompts before losing edits.
- Connections remain visible when **Labels** is off. Arrowheads show their
  direction; separate relations between the same concepts are preserved.
- The generator keeps **My schemas** and the advanced system prompt in collapsible
  sections. Its steps and action bar are compact on mobile; the map editor scrolls
  within the available space instead of extending behind the app navigation.
- **PDF Schemas**:
  - The **PDF Schemas** button on a PDF page opens the schemas map in an overlay.
    The view lists schemas grouped by PDF and shows the schema associated with the
    open PDF (or offers to generate one). Collapse branches, edit the graph, save,
    and open the schema page with **Open schema**.
  - The map is also a **tab**, with the overlay available from the PDF button.
    It can be opened from the extension button, the extension's **Opens** menu, or
    the generator's **PDF Schemas** button. The schemas selector and **My schemas**
    list are grouped by PDF.
  - On PDF pages, click **×** on the floating **PDF Schemas** button to dismiss it
    from the PDF text for the current session (reloading the extension restores
    it). The map tab remains available.
- **Open page** opens the Gamma page with the collapsible Mermaid diagram.

## Permissions and services

- **Permission:** `ai`, used by the `flowchart` action through Gamma's `ctx.ai`.
  Generation needs this permission and an AI model available to the account.
- **Data sent to AI:** the selected PDF's extractable text (up to 100,000
  characters), selected page text, highlights, notes and comments, figure captions,
  and the generation settings/instructions. Gamma sends the request to the model
  provider configured for that account. The provider's own data handling applies.
  The extension sends extracted text, not the original PDF file.
- **Gamma services:** the browser uses the signed-in session for Gamma's
  `/api/blocks`, `/api/annotations`, `/api/ai/models`, and `/api/extensions`
  endpoints. Generation and PDF text extraction run through the Gamma server and
  its workspace files. The extension makes no direct requests to other services.
- **Credentials:** the extension has no bundled API key and does not save account
  passwords or session cookies. Browser requests use the existing signed-in Gamma
  session; AI credentials remain configured in Gamma.
- **What is stored:** saved graphs, source-page IDs, statistics, and diagram
  layout are written to pages and blocks in the user's Gamma library under
  «Schemi». The selected model and custom system prompt are extension settings in
  Gamma. Collapsed map branches are kept in the current browser's `localStorage`.
  The extension backend keeps no separate copy of generated content.
- **Requirements:** Gamma extension API `^2.1.0`, Gamma's built-in AI and PDF
  text-extraction services, and access to the selected workspace PDFs. No extra
  Python package is required by this extension. Scanned PDFs need OCR available
  in Gamma. Node.js 22 is only needed to run the optional local graph tests.

Uninstalling or disabling the extension does not delete schema pages from the
library. To remove generated data, delete those pages from «Schemi». Reinstalling
an earlier extension release leaves the pages in place; versions before this
release may not understand later graph fields, so back up the library before
testing a rollback on valuable data.

## Usage

1. Enable the extension and grant AI permission.
2. Open **Schema Builder** (tab) or ask the assistant in chat to use the
   `flowchart` action.
3. In **AI model**, choose a model (or keep Gamma's per-task default). The list
   comes from the AI connections configured in Gamma.
4. Choose a **PDF** and a scope: whole file, physical range, or highlights, then
   press **Next: settings**.
5. Set depth, direction, language, extra instructions, and (optionally) the custom
   system prompt. Press **Generate and save schema**. The page is created in
   «Schemi» and the diagram is in a collapsible block. From the schema card you can
   press **Preview** to view it rendered, or copy the Mermaid/block content.
6. Reopen the schema from **My schemas** (or the library's «Schemi» folder).
   **Regenerate more concise** updates the page instead of creating a new one.
   To edit the map content, use **Map → Edit**.
7. To view the map while reading a PDF, use the **PDF Schemas** tab or the floating
   button on the PDF page. The floating button opens the map in an overlay for the
   current PDF. In the generator, **PDF Schemas** opens the map for the selected
   PDF. Schemas are grouped by PDF in both the map and **My schemas**.

## Settings and prompt

- The interface is in English.
- The built-in generation prompt is in Italian by default. In **Schema Builder →
  Settings → Schema settings**, edit **Custom system prompt** to replace it (the
  prompt can be written in Italian or any other language). Leave the field empty
  or press **Restore default** to restore the built-in Italian prompt.

## Structure

- `gamma.json` — manifest, views (`map` and `builder` tabs, `map-dialog` overlay),
  the `activate` hook, the `flowchart` action, and chat arguments.
- `ui.js` — browser interface; saves to the library, lists schemas, map editor,
  **PDF Schemas** view, prompt settings, and floating PDF button. Uses Gamma's
  React component and the extension backend.
- `ui.css` — styles scoped with `.gsb-*`, following Gamma's light/dark theme.
- `server.py` — `flowchart` action: JSON prompt, validation, graph, and Mermaid.
- `gamma.schema.json` — manifest JSON schema for the editor.
- `LICENSE` — MIT.

## Notes

Install the published release with **Add from GitHub…** using tag `v1.0.0`.
The Python action module defines its handlers when imported; it reads PDF files
and calls AI only when the corresponding action is invoked.

## Local regression checks

Run `node --test tests/schema-map.test.cjs` for graph connection and rendering
regressions. These tests use Node's built-in runner and do not call Gamma or AI.
