// Schema Builder.
// Reads the selection via /api/blocks and /api/annotations, calls
// gamma.backend.call("flowchart", args) for AI, and saves the result to the
// Gamma library (the «Schemi» folder).

// Mirror of server.py SYSTEM; the settings view keeps it editable.
const DEFAULT_SYSTEM_PROMPT = "Sei un esperto che costruisce schemi concettuali come grafi di concetti e relazioni.\nDevi restituire SOLO un oggetto JSON valido, senza testo, commenti o code fence.\n\nFormato:\n{\n  \"title\": \"titolo breve dello schema\",\n  \"groups\": [{\"id\": \"g1\", \"label\": \"nome gruppo\"}],\n  \"nodes\": [\n    {\"id\": \"n1\", \"label\": \"concetto\", \"group\": \"g1\", \"highlight\": false}\n  ],\n  \"edges\": [\n    {\"from\": \"n1\", \"to\": \"n2\", \"label\": \"comprende\"}\n  ]\n}\n\nRegole:\n- Un solo nodo per concetto. Non ripetere lo stesso concetto con id diversi: usa la stessa etichetta e un solo nodo, poi collegalo dove serve.\n- ID nodo univoci (`n1`, `n2`...), etichette brevi (2-6 parole) in italiano salvo indicazione; gruppi facoltativi (max 6) con id `g1`, `g2`...\n- Ogni relazione ha una label breve (1-4 parole) che dice cosa fa il collegamento: \"comprende\", \"comunica con\", \"dà passaggio a\", \"si articola con\", \"delimita\", \"forma\", \"accoglie\", \"origina\", \"si inserisce in\", \"appartiene a\". Non inventare relazioni: usa solo quelle affermate dal materiale. Se il testo dice una relazione più precisa di \"comprende\", usa quella.\n- Usa `highlight: true` solo per i nodi che citano esplicitamente passaggi evidenziati o note dell'utente.\n- Rispetta il budget di nodi indicato. Non aggiungere contenuti che non sono nel materiale; in dubbio usa nodi più generali o ometti.\n- Niente HTML né caratteri che rompano Mermaid (`<`, `>`, `|`, virgolette doppie): usa apostrofi e parole.\n- Se il materiale è lacunoso, crea uno schema parziale con ciò che c'è, senza chiedere chiarimenti.\n- Restituisci solo l'oggetto JSON.";

function apiHeaders(gamma) {
  return { "X-Gamma-Workspace": String(gamma?.workspace?.id || "") };
}

async function getJson(gamma, url) {
  const response = await fetch(url, { credentials: "include", headers: apiHeaders(gamma) });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).detail || "";
    } catch (_) {
      detail = "";
    }
    throw new Error(detail || `Request failed (${response.status})`);
  }
  return response.json();
}

async function sendJson(gamma, url, method, body) {
  const response = await fetch(url, {
    method,
    credentials: "include",
    headers: { ...apiHeaders(gamma), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await response.json();
  } catch (_) {
    data = {};
  }
  if (!response.ok) {
    const detail = data?.detail;
    const message = typeof detail === "string" ? detail : detail?.message;
    throw new Error(message || `Request failed (${response.status})`);
  }
  return data;
}

function extensionIdFor(gamma, root) {
  if (gamma?.id) return String(gamma.id);
  const host = root?.closest?.("[data-extension]");
  return host?.getAttribute?.("data-extension") || "";
}

function groupModelsByProvider(models) {
  const groups = [];
  const index = new Map();
  for (const model of models || []) {
    const key = model.provider_name || model.provider || "Other";
    let group = index.get(key);
    if (!group) {
      group = { label: key, models: [] };
      index.set(key, group);
      groups.push(group);
    }
    group.models.push(model);
  }
  return groups;
}

const textOf = (block) => String(block?.content || "").trim();
const searchableTextOf = (block) => textOf(block) || String(block?.properties?.quote || "").trim();
const normalize = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
const isHighlight = (block) => Boolean(block?.properties?.pdf_position) && !block.properties?.ink && !block.properties?.text_box && !block.properties?.picture && !block.properties?.sheet;
const isNote = (block) => !block?.properties?.pdf_position && !block?.properties?.text_box && !block?.properties?.picture && !block?.properties?.ink && !block?.properties?.sheet;

function pageNumberOf(block) {
  const n = block?.properties?.pdf_position?.pageNumber;
  return typeof n === "number" ? n : null;
}

function noteOfHighlight(block) {
  const out = [];
  const own = textOf(block);
  if (own) out.push(own);
  const walk = (items) => {
    for (const child of items || []) {
      if (isHighlight(child)) continue;
      const t = textOf(child);
      if (t) out.push(t);
      walk(child.children);
    }
  };
  walk(block?.children);
  return out.join("\n");
}

const SCHEMA_FOLDER = "Schemi";
let lastPdfPageId = "";

const mermaidFrom = (text) => {
  // Gamma saves the diagram inside a callout: every Mermaid block line
  // starts with "> ". Strip those prefixes before looking for the fence.
  const flattened = String(text || "")
    .split("\n")
    .map((line) => line.replace(/^\s*>\s?/, ""))
    .join("\n");
  const m = flattened.match(/```mermaid\s*\n([\s\S]*?)```/i);
  return m && /^(flowchart|graph)\b/i.test(m[1].trim()) ? m[1].trim() : "";
};

function titleOf(page, fallback = "Page") {
  // A Gamma page's title is its content; properties.meta.title is the article
  // title (e.g. of a PDF) and should only be used as a fallback.
  for (const candidate of [page?.content, page?.properties?.meta?.title, page?.title, page?.id]) {
    const value = String(candidate ?? "").trim();
    if (value) return value;
  }
  return fallback;
}

function pageFormat(page) {
  const doc = page?.properties?.doc;
  if (!doc) return "Note";
  const format = String(doc.format || "").toLowerCase();
  if (format === "pdf" || /\.pdf$/i.test(String(doc.name || page?.content || ""))) return "PDF";
  return "File";
}

function flattenTree(root) {
  // In Gamma, all library pages are in root.children, including those stored
  // in folders: root.folders contains only the folders. Do not filter by
  // properties.doc/meta: plain notes are pages too.
  const folders = [];
  const parentOf = new Map();
  const walk = (nodes, path, parent) => {
    for (const node of nodes || []) {
      if (!node?.id) continue;
      const p = [...path, node.content || node.id];
      folders.push({ id: node.id, name: node.content || node.id, path: p.join(" / "), parent, node });
      parentOf.set(node.id, parent);
      walk(node.children, p, node.id);
    }
  };
  walk(root?.folders?.children, [], "");
  const labels = (root?.labels?.children || [])
    .filter((node) => node?.id)
    .map((node) => ({ id: node.id, name: node.content || node.id }));
  const pages = (root?.children || []).filter((node) => node?.id && node.kind !== "folder" && node.kind !== "label");
  return { folders, labels, pages, parentOf };
}

function subtreeIds(folderId, parentOf) {
  const children = new Map();
  for (const [id, parent] of parentOf.entries()) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  const out = new Set();
  const stack = [folderId];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    for (const child of children.get(id) || []) stack.push(child);
  }
  return out;
}

async function childrenOf(gamma, blockId) {
  const data = await getJson(gamma, `/api/blocks/${encodeURIComponent(blockId)}/children`);
  return data.children || data.blocks || [];
}

async function subtreeOf(gamma, pageId) {
  try {
    const data = await getJson(gamma, `/api/blocks/${encodeURIComponent(pageId)}/subtree`);
    if (data?.block) return data.block;
  } catch (_) {
    // fallback: ricostruisce dalle chiamate children
  }
  const page = { id: pageId, children: [] };
  const fill = async (node) => {
    const kids = await childrenOf(gamma, node.id);
    node.children = kids;
    for (const kid of kids) await fill(kid);
  };
  await fill(page);
  return page;
}

function rowsOf(root) {
  const rows = [];
  const walk = (block) => {
    if (!block) return;
    rows.push(block);
    for (const child of block.children || []) walk(child);
  };
  walk(root);
  return rows;
}

function pageNotes(gamma, pageId) {
  return getJson(gamma, `/api/annotations?scope=${encodeURIComponent(pageId)}&state=all&format=json`).catch(() => ({ entries: [] }));
}

async function extractPage(gamma, pageId, title) {
  const subtree = await subtreeOf(gamma, pageId);
  const rows = rowsOf(subtree);
  const text = [];
  const notes = [];
  const figures = [];
  const highlights = [];
  for (const block of rows) {
    if (block.id === pageId || block.kind === "page") continue;
    const content = textOf(block);
    if (isHighlight(block)) {
      const quote = String(block.properties?.quote || "").trim();
      const note = noteOfHighlight(block);
      highlights.push({ id: block.id, quote, note, page_title: title, page_number: pageNumberOf(block) });
      if (quote) notes.push(`Evidenziato${pageNumberOf(block) ? ` (p. ${pageNumberOf(block)})` : ""}: ${quote}`);
      if (note) notes.push(`Nota${pageNumberOf(block) ? ` (p. ${pageNumberOf(block)})` : ""}: ${note}`);
    } else if (block.properties?.picture || block.properties?.sheet) {
      if (content) figures.push({ caption: content, page_number: pageNumberOf(block), page_title: title });
    } else if (block.properties?.text_box) {
      if (content) text.push(content);
    } else if (isNote(block) && !mermaidFrom(content)) {
      if (content) text.push(content);
    }
  }
  const ann = await pageNotes(gamma, pageId);
  const noteKey = (line) => normalize(line);
  const seen = new Set(notes.map(noteKey));
  const pushNote = (line) => {
    const key = noteKey(line);
    if (key && !seen.has(key)) {
      seen.add(key);
      notes.push(line);
    }
  };
  for (const entry of ann.entries || []) {
    const where = entry.where || {};
    if (where.quote) pushNote(`Evidenziato${where.page ? ` (p. ${where.page})` : ""}: ${where.quote}`);
    if (where.note) pushNote(`Nota: ${where.note}`);
    for (const c of entry.comments || []) if (c.body) pushNote(`Commento: ${c.body}`);
  }
  return {
    page: { id: pageId, title, text: text.join("\n\n"), notes: [...new Set(notes)].join("\n\n") },
    highlights,
    figures,
  };
}

async function loadPages(gamma, refs, extractedById = null) {
  const pages = [];
  const highlights = [];
  const figures = [];
  for (const ref of refs) {
    const extracted = (extractedById && extractedById.get(ref.id)) || (await extractPage(gamma, ref.id, ref.title));
    if (extractedById) extractedById.set(ref.id, extracted);
    pages.push(extracted.page);
    highlights.push(...extracted.highlights);
    figures.push(...extracted.figures);
  }
  return { pages, highlights, figures };
}

async function loadSelection(gamma, scope, params) {
  const root = await getJson(gamma, "/api/blocks/root/children");
  const tree = flattenTree(root);
  const rawPages = tree.pages.map((p) => ({ id: p.id, title: titleOf(p), properties: p.properties || {} }));
  const schemaIds = schemaFolderIds(tree);
  const schemaPageIds = new Set(rawPages
    .filter((p) => (p.properties.folders || []).some((id) => schemaIds.has(id)))
    .map((p) => p.id));
  const allPages = rawPages.filter((p) => !schemaPageIds.has(p.id));

  if (scope === "highlights") {
    const ids = new Set(params.highlightIds);
    if (!ids.size) throw new Error("Choose at least one highlight.");
    const doc = await getJson(gamma, "/api/annotations?scope=home&state=all&format=json");
    const allEntries = doc.entries || [];
    const selectedEntries = allEntries.filter((e) => ids.has(e.block_id) || ids.has(e.id));
    const pageIds = [...new Set(selectedEntries.map((e) => e.page_id).filter(Boolean))];
    if (!pageIds.length) throw new Error("The selected highlights do not belong to any available page.");
    const loaded = await loadPages(gamma, pageIds.map((id) => ({ id, title: titleOf(allPages.find((p) => p.id === id)) })));
    const pickedIds = new Set([...ids, ...selectedEntries.map((e) => e.block_id || e.id)]);
    const picked = loaded.highlights.filter((h) => pickedIds.has(h.id));
    const entries = selectedEntries;
    const fallback = entries.map((e) => ({
      id: e.block_id || e.id,
      quote: e.where?.quote || "",
      note: e.where?.note || (e.comments || []).map((c) => c.body).filter(Boolean).join("\n"),
      page_title: e.file || "",
      page_number: e.where?.page || null,
    }));
    const pdfByPage = new Map();
    for (const entry of selectedEntries) {
      const pageId = entry.page_id;
      const known = allPages.find((item) => item.id === pageId);
      if (!known || pageFormat(known) !== "PDF") continue;
      if (!pdfByPage.has(pageId)) pdfByPage.set(pageId, { page_id: pageId, title: known.title, pages: [] });
      const pageNumber = Number(entry.where?.page);
      if (Number.isInteger(pageNumber) && pageNumber > 0) pdfByPage.get(pageId).pages.push(pageNumber);
    }
    const pdfSources = [...pdfByPage.values()].map((item) => ({
      ...item,
      pages: [...new Set(item.pages)].sort((a, b) => a - b),
    }));
    return {
      pages: loaded.pages,
      highlights: picked.length ? picked : fallback,
      figures: loaded.figures,
      pdfSources,
      selectionLabel: `${ids.size} highlight/note`,
    };
  }

  if (scope === "folder" || scope === "label") {
    let picked = [];
    let label = "";
    if (scope === "folder") {
      const folder = tree.folders.find((f) => f.id === params.folder) || tree.folders.find((f) => f.name.toLowerCase() === String(params.folder || "").toLowerCase());
      if (!folder) throw new Error("Choose a folder.");
      label = folder.path;
      const ids = subtreeIds(folder.id, tree.parentOf);
      picked = allPages.filter((p) => (p.properties.folders || []).some((id) => ids.has(id)));
    } else {
      const lab = tree.labels.find((l) => l.id === params.label) || tree.labels.find((l) => l.name.toLowerCase() === String(params.label || "").toLowerCase());
      if (!lab) throw new Error("Choose a label.");
      label = lab.name;
      picked = allPages.filter((p) => (p.properties.labels || []).includes(lab.id));
    }
    if (!picked.length) throw new Error("The selection contains no pages.");
    const out = await loadPages(gamma, picked.map((p) => ({ id: p.id, title: p.title })));
    const pdfSources = picked
      .filter((p) => pageFormat(p) === "PDF")
      .map((p) => ({ page_id: p.id, title: p.title }));
    return { ...out, selectionLabel: label, pdfSources };
  }

  let refs = [];
  if (scope === "page") {
    if (!params.openPageId) throw new Error("No page is open: choose a page.");
    if (schemaPageIds.has(params.openPageId)) {
      throw new Error("This is a schema page: choose a study page to generate a new one.");
    }
    const match = allPages.find((p) => p.id === params.openPageId);
    refs = [{ id: params.openPageId, title: match?.title || titleOf(await subtreeOf(gamma, params.openPageId)) }];
  } else if (scope === "range") {
    const first = params.first;
    const last = params.last;
    const i = allPages.findIndex((p) => p.id === first?.id);
    const j = allPages.findIndex((p) => p.id === last?.id);
    if (i < 0 || j < 0) throw new Error("Choose two pages for the range.");
    const fromIndex = Math.min(i, j);
    const toIndex = Math.max(i, j);
    if (fromIndex !== toIndex
        && pageFormat(allPages[fromIndex]) === "PDF"
        && pageFormat(allPages[toIndex]) === "PDF") {
      throw new Error("A range cannot start and end in two different PDFs. Use «From PDF» and specify the PDF's physical pages.");
    }
    refs = allPages.slice(fromIndex, toIndex + 1).map((p) => ({ id: p.id, title: p.title }));
  } else if (scope === "chapter") {
    const start = normalize(params.startMarker);
    const end = normalize(params.endMarker);
    if (!start || !end) throw new Error("Enter the two chapter markers.");
    let startIndex = -1;
    let endIndex = -1;
    for (let n = 0; n < allPages.length; n += 1) {
      const rows = rowsOf(await subtreeOf(gamma, allPages[n].id));
      const content = normalize(rows.map(searchableTextOf).join("\n"));
      if (startIndex < 0 && content.includes(start)) startIndex = n;
      if (content.includes(end)) endIndex = n;
    }
    if (startIndex < 0 || endIndex < 0) throw new Error("I could not find both markers in the pages.");
    if (endIndex < startIndex) throw new Error("The closing marker comes before the opening one: check the selection.");
    if (startIndex !== endIndex
        && pageFormat(allPages[startIndex]) === "PDF"
        && pageFormat(allPages[endIndex]) === "PDF") {
      throw new Error("A chapter cannot start and end in two different PDFs. Use «From PDF» and specify the PDF's physical pages.");
    }
    refs = allPages.slice(startIndex, endIndex + 1).map((p) => ({ id: p.id, title: p.title }));
  }
  if (!refs.length) throw new Error("No page selected.");
  const out = await loadPages(gamma, refs);
  const selectedIds = new Set(refs.map((ref) => ref.id));
  const pdfSources = allPages
    .filter((p) => selectedIds.has(p.id) && pageFormat(p) === "PDF")
    .map((p) => ({ page_id: p.id, title: p.title }));
  return {
    ...out,
    pdfSources,
    selectionLabel: refs.length === 1 ? refs[0].title : `${refs.length} pages (${refs[0].title} → ${refs[refs.length - 1].title})`,
  };
}


async function loadPdfSelection(gamma, params) {
  const root = await getJson(gamma, "/api/blocks/root/children");
  const tree = flattenTree(root);
  const rawPages = tree.pages.map((page) => ({ id: page.id, title: titleOf(page), properties: page.properties || {} }));
  const schemaIds = schemaFolderIds(tree);
  const allPages = rawPages.filter((page) => !(page.properties.folders || []).some((id) => schemaIds.has(id)));
  const pdfPage = allPages.find((page) => page.id === params.pdfId);
  if (!pdfPage) throw new Error("Choose a PDF.");
  const title = pdfPage.title;

  if (params.pdfScope === "whole") {
    const out = await loadPages(gamma, [{ id: pdfPage.id, title }]);
    return {
      ...out,
      pdfSources: [{ page_id: pdfPage.id, title }],
      selectionLabel: title,
      actionScope: "page",
    };
  }

  if (params.pdfScope === "range") {
    const from = Number(params.pdfFrom);
    const to = Number(params.pdfTo);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
      throw new Error("Enter two valid physical PDF pages (e.g. 86–90).");
    }
    const extracted = await extractPage(gamma, pdfPage.id, title);
    const ann = await pageNotes(gamma, pdfPage.id);
    const entries = ann.entries || [];
    const inRange = (n) => Number.isInteger(n) && n >= from && n <= to;
    const highlights = extracted.highlights.filter((item) => inRange(item.page_number));
    const figures = extracted.figures.filter((item) => inRange(item.page_number));
    const byPage = new Map();
    const layer = (n) => {
      let entry = byPage.get(n);
      if (!entry) {
        entry = { page: n, notes: [] };
        byPage.set(n, entry);
      }
      return entry;
    };
    for (const item of highlights) {
      const entry = layer(item.page_number);
      if (item.quote) entry.notes.push(`Evidenziato (p. ${item.page_number}): ${item.quote}`);
      if (item.note) entry.notes.push(`Nota (p. ${item.page_number}): ${item.note}`);
    }
    for (const item of figures) layer(item.page_number);
    for (const annEntry of entries) {
      const n = annEntry.where?.page;
      if (!inRange(n)) continue;
      const entry = layer(n);
      const where = annEntry.where || {};
      if (where.quote) entry.notes.push(`Evidenziato (p. ${n}): ${where.quote}`);
      if (where.note) entry.notes.push(`Nota (p. ${n}): ${where.note}`);
      for (const comment of annEntry.comments || []) {
        if (comment.body) entry.notes.push(`Commento (p. ${n}): ${comment.body}`);
      }
    }
    const pages = [...byPage.values()]
      .sort((a, b) => a.page - b.page)
      .map((item) => ({
        id: `${pdfPage.id}#p${item.page}`,
        title: `${title} — p. ${item.page}`,
        text: "",
        notes: [...new Set(item.notes)].join("\n\n"),
        page: item.page,
      }));
    return {
      pages,
      highlights,
      figures,
      pdfSources: [{ page_id: pdfPage.id, title, first: from, last: to }],
      selectionLabel: `${title} · pp. ${from}–${to}`,
      actionScope: "range",
    };
  }

  if (params.pdfScope === "highlights") {
    const ids = new Set(params.highlightIds);
    if (!ids.size) throw new Error("Choose at least one highlight or note from the PDF.");
    const ann = await pageNotes(gamma, pdfPage.id);
    const entries = (ann.entries || []).filter((entry) => ids.has(entry.block_id) || ids.has(entry.id));
    if (!entries.length) throw new Error("The selected highlights do not belong to the selected PDF.");
    const extracted = await extractPage(gamma, pdfPage.id, title);
    const picked = extracted.highlights.filter((item) => ids.has(item.id));
    const fallback = entries.map((entry) => ({
      id: entry.block_id || entry.id,
      quote: entry.where?.quote || "",
      note: entry.where?.note || (entry.comments || []).map((comment) => comment.body).filter(Boolean).join("\n"),
      page_title: title,
      page_number: entry.where?.page || null,
    }));
    const highlights = picked.length ? picked : fallback;
    const notes = [];
    for (const item of highlights) {
      if (item.quote) notes.push(`Evidenziato${item.page_number ? ` (p. ${item.page_number})` : ""}: ${item.quote}`);
      if (item.note) notes.push(`Nota${item.page_number ? ` (p. ${item.page_number})` : ""}: ${item.note}`);
    }
    for (const annEntry of entries) {
      const where = annEntry.where || {};
      if (where.quote) notes.push(`Evidenziato${where.page ? ` (p. ${where.page})` : ""}: ${where.quote}`);
      if (where.note) notes.push(`Nota: ${where.note}`);
      for (const comment of annEntry.comments || []) if (comment.body) notes.push(`Commento: ${comment.body}`);
    }
    const pageNumbers = new Set(highlights.map((item) => item.page_number).filter((n) => n != null));
    for (const annEntry of entries) {
      const pageNumber = Number(annEntry.where?.page);
      if (Number.isInteger(pageNumber) && pageNumber > 0) pageNumbers.add(pageNumber);
    }
    const figures = extracted.figures.filter((item) => item.page_number != null && pageNumbers.has(item.page_number));
    const pdfPages = [...pageNumbers].sort((a, b) => a - b);
    return {
      pages: [{
        id: pdfPage.id,
        title,
        text: extracted.page.text,
        notes: [...new Set(notes)].join("\n\n"),
      }],
      highlights,
      figures,
      pdfSources: [{ page_id: pdfPage.id, title, pages: pdfPages }],
      selectionLabel: `${ids.size} highlight/note`,
      actionScope: "highlights",
    };
  }

  throw new Error("Unrecognized PDF selection type.");
}

function newSchemaId() {
  return "gsb" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function schemaFolderIds(tree) {
  const folder = (tree?.folders || []).find((item) => normalize(item.name) === normalize(SCHEMA_FOLDER));
  return folder ? subtreeIds(folder.id, tree.parentOf) : new Set();
}

function savedDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function schemaSourcePageIds(selection) {
  const ids = [];
  const seen = new Set();
  const push = (value) => {
    const id = String(value || "").trim();
    if (!id || id.includes("#") || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const source of selection?.pdfSources || []) push(source.page_id);
  for (const page of selection?.pages || []) push(page.id);
  return ids;
}

function schemaSourcePageIdsFromText(text) {
  const ids = [];
  const seen = new Set();
  const body = String(text || "");
  const link = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
  let match;
  while ((match = link.exec(body))) {
    const id = String(match[1] || "").trim();
    if (!id || id.includes("#") || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function schemaPdfGroups(rows, pages, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const allPages = Array.isArray(pages) ? pages : [];
  const pageById = new Map(allPages.map((page) => [String(page.id), page]));
  const order = new Map();
  let index = 0;
  for (const page of allPages) {
    if (pageFormat(page) === "PDF") order.set(String(page.id), index++);
  }
  const groups = new Map();
  const add = (key, pdf, row) => {
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        pdfId: pdf ? String(pdf.id) : "",
        title: pdf ? titleOf(pdf) : "No PDF",
        rows: [],
      });
    }
    groups.get(key).rows.push(row);
  };
  for (const row of list) {
    const pdfs = [];
    const seen = new Set();
    for (const sourceId of row.meta?.sourcePageIds || []) {
      const key = String(sourceId || "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const page = pageById.get(key);
      if (page && pageFormat(page) === "PDF") pdfs.push(page);
    }
    const pdf = pdfs[0] || null;
    add(pdf ? String(pdf.id) : "__other__", pdf, row);
  }
  const current = String(options.currentPdfId || "");
  return [...groups.values()]
    .map((group) => ({ ...group, current: Boolean(current) && group.pdfId === current }))
    .sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      const ai = a.pdfId ? order.get(a.pdfId) : undefined;
      const bi = b.pdfId ? order.get(b.pdfId) : undefined;
      if (ai != null || bi != null) {
        if (ai == null) return 1;
        if (bi == null) return -1;
        if (ai !== bi) return ai - bi;
      }
      return 0;
    });
}

function sourceMarkdown(selection) {
  const parts = [];
  const seen = new Set();
  const push = (id, label) => {
    const key = String(id || "").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const text = String(label || "Page")
      .replace(/[\[\]|]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90) || "Page";
    parts.push(`[[${key}|${text}]]`);
  };
  for (const source of selection.pdfSources || []) {
    let where = "";
    if (Array.isArray(source.pages) && source.pages.length) {
      where = `, pp. ${source.pages.slice(0, 6).join(", ")}${source.pages.length > 6 ? "…" : ""}`;
    } else if (source.first || source.last) {
      where = `, pp. ${source.first || 1}–${source.last || "end"}`;
    }
    push(source.page_id, `${source.title || "PDF"}${where}`);
  }
  for (const page of selection.pages || []) {
    if (String(page.id || "").includes("#")) continue;
    push(page.id, page.title);
  }
  if (!parts.length) return "";
  return `Sources: ${parts.slice(0, 5).join(" · ")}${parts.length > 5 ? ` · and ${parts.length - 5} more` : ""}.`;
}

function schemaIntro(selection) {
  const when = new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
  const sources = sourceMarkdown(selection);
  return `Schema generated on ${when}.${sources ? ` ${sources}` : ""}`;
}

function schemaPageTitle(response, selection) {
  const raw = String(response?.title || selection?.selectionLabel || "Schema")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `Schema · ${raw || "Untitled"}`;
}

function schemaCallout(response) {
  const graph = response?.graph || {};
  const stats = response?.stats || {};
  const nodes = stats.nodes ?? (graph.nodes || []).length;
  const edges = stats.edges ?? (graph.edges || []).length;
  const summary = `Schema · ${nodes} nodes · ${edges} ${edges === 1 ? "relation" : "relations"}`;
  const body = String(response?.mermaid || "")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const fenced = ["> ```mermaid", body, "> ```"].join("\n");
  return `> [!note]+ ${summary}\n>\n${fenced}`;
}

function schemaGraphStats(graph) {
  return {
    nodes: Array.isArray(graph?.nodes) ? graph.nodes.length : 0,
    edges: Array.isArray(graph?.edges) ? graph.edges.length : 0,
    groups: Array.isArray(graph?.groups) ? graph.groups.length : 0,
  };
}

function schemaMermaidText(value, limit = 120) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit)
    .replace(/"/g, "'")
    .replace(/\|/g, "/")
    .replace(/[<>]/g, "")
    .replace(/`/g, "'");
}

function renderMermaidFromGraph(graph) {
  const direction = String(graph?.direction || "TB").toUpperCase() === "LR" ? "LR" : "TB";
  const groups = Array.isArray(graph?.groups) ? graph.groups : [];
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const lines = [`flowchart ${direction}`];
  const grouped = new Set();
  for (const group of groups) {
    const id = String(group?.id || "");
    if (!id) continue;
    const members = nodes.filter((node) => String(node?.group || "") === id);
    if (!members.length) continue;
    lines.push(`  subgraph ${id}["${schemaMermaidText(group.label || id)}"]`);
    for (const node of members) {
      lines.push(`    ${node.id}["${schemaMermaidText(node.label || node.id)}"]`);
      grouped.add(String(node.id));
    }
    lines.push("  end");
  }
  for (const node of nodes) {
    if (grouped.has(String(node.id))) continue;
    lines.push(`  ${node.id}["${schemaMermaidText(node.label || node.id)}"]`);
  }
  for (const edge of edges) {
    if (!edge?.from || !edge?.to) continue;
    if (edge.label) lines.push(`  ${edge.from} -->|${schemaMermaidText(edge.label)}| ${edge.to}`);
    else lines.push(`  ${edge.from} --> ${edge.to}`);
  }
  const highlighted = nodes.filter((node) => node?.highlight).map((node) => node.id);
  if (highlighted.length) {
    lines.push("  classDef gsbhl fill:#fef3c7,stroke:#d97706,color:#111111");
    for (const id of highlighted) lines.push(`  class ${id} gsbhl`);
  }
  return lines.join("\n");
}

function pruneSchemaLayout(graph, positions) {
  const valid = new Set((graph?.nodes || []).map((node) => String(node.id)));
  const out = {};
  for (const [id, position] of Object.entries(positions || {})) {
    const key = String(id);
    const x = Number(position?.x);
    const y = Number(position?.y);
    if (!valid.has(key) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    out[key] = { x: Math.round(Math.max(0, x)), y: Math.round(Math.max(0, y)) };
  }
  return out;
}

function uniqueSchemaNodeId(graph) {
  const used = new Set((graph?.nodes || []).map((node) => String(node.id)));
  let index = 1;
  while (used.has(`n${index}`)) index += 1;
  return `n${index}`;
}

// Only real graph nodes can be connected. Keep differently labelled relations.
function connectSchemaNodes(graph, sourceId, targetIds, relation) {
  const valid = new Set((graph.nodes || []).map((node) => String(node.id)));
  const from = String(sourceId || "");
  if (!valid.has(from)) throw new Error("Choose a concept as the starting node.");
  const label = String(relation || "").trim().slice(0, 80);
  if (!label) throw new Error("Describe the relation between these concepts.");
  const edges = [...(graph.edges || [])];
  let added = 0;
  for (const to of new Set((targetIds || []).map(String))) {
    if (!valid.has(to) || to === from) continue;
    if (edges.some((edge) => String(edge.from) === from && String(edge.to) === to
        && normalize(edge.label) === normalize(label))) continue;
    edges.push({ from, to, label });
    added += 1;
  }
  return { graph: { ...graph, edges }, added };
}

// Detaching removes the parent relationship, never either concept or its children.
function detachSchemaNode(graph, parentId, nodeId) {
  const valid = new Set((graph.nodes || []).map((node) => String(node.id)));
  const from = String(parentId || "");
  const to = String(nodeId || "");
  if (!valid.has(from) || !valid.has(to) || from === to) {
    throw new Error("Choose a concept and its parent.");
  }
  const previous = graph.edges || [];
  const edges = previous.filter((edge) => !(String(edge.from) === from && String(edge.to) === to));
  return { graph: { ...graph, edges }, removed: previous.length - edges.length };
}

function removeSchemaRelation(graph, index) {
  if (!Number.isInteger(index) || index < 0 || index >= (graph.edges || []).length) {
    throw new Error("This connection no longer exists.");
  }
  return { ...graph, edges: graph.edges.filter((_, position) => position !== index) };
}

async function ensureSchemaFolder(gamma) {
  const readTree = async () => flattenTree(await getJson(gamma, "/api/blocks/root/children"));
  let tree = await readTree();
  let folder = tree.folders.find((item) => normalize(item.name) === normalize(SCHEMA_FOLDER));
  if (folder) return folder.id;
  const id = newSchemaId();
  await sendJson(gamma, "/api/pages/folders/ops", "POST", {
    client: `gsb-${Date.now()}`,
    ops: [{ op: "insert", id, parent: "folders", content: SCHEMA_FOLDER }],
  });
  tree = await readTree();
  folder = tree.folders.find((item) => normalize(item.name) === normalize(SCHEMA_FOLDER));
  if (!folder) throw new Error("I couldn't create the «Schemi» folder.");
  return folder.id;
}

async function uniqueSchemaTitle(gamma, baseTitle) {
  const tree = flattenTree(await getJson(gamma, "/api/blocks/root/children"));
  const ids = schemaFolderIds(tree);
  const used = new Set((tree.pages || [])
    .filter((page) => (page.properties?.folders || []).some((id) => ids.has(id)))
    .map((page) => titleOf(page)));
  if (!used.has(baseTitle)) return baseTitle;
  let n = 2;
  while (used.has(`${baseTitle} ${n}`)) n += 1;
  return `${baseTitle} ${n}`;
}

async function saveSchemaPage(gamma, response, selection, options = {}) {
  const graph = response?.graph;
  if (!graph || !Array.isArray(graph.nodes)) {
    throw new Error("The generator did not return the schema graph.");
  }
  const stats = response.stats || {
    nodes: graph.nodes.length,
    edges: (graph.edges || []).length,
    groups: (graph.groups || []).length,
  };
  const title = schemaPageTitle(response, selection);
  const callout = schemaCallout(response);
  const intro = schemaIntro(selection);
  const meta = {
    v: 1,
    title: response.title || selection.selectionLabel || "Schema",
    selectionLabel: selection.selectionLabel || "",
    depth: options.depth,
    language: options.language,
    direction: options.direction,
    stats,
    warnings: Array.isArray(response.warnings) ? response.warnings : [],
    graph,
    sourcePageIds: schemaSourcePageIds(selection),
    createdAt: new Date().toISOString(),
  };
  const existing = options.update && options.update.pageId ? options.update : null;

  if (existing) {
    try {
      const pageBlock = await getJson(gamma, `/api/blocks/${encodeURIComponent(existing.pageId)}`);
      const keptTitle = titleOf(pageBlock, title);
      await sendJson(gamma, `/api/blocks/${encodeURIComponent(existing.pageId)}`, "PUT", {
        content: keptTitle,
        properties: { ...(pageBlock.properties || {}), gsbSchema: meta },
      });
      let introBlockId = existing.introBlockId || "";
      let blockId = existing.blockId || "";
      if (introBlockId) {
        const introBlock = await getJson(gamma, `/api/blocks/${encodeURIComponent(introBlockId)}`);
        await sendJson(gamma, `/api/blocks/${encodeURIComponent(introBlockId)}`, "PUT", {
          content: intro,
          properties: { ...(introBlock.properties || {}), gsbSchemaBlock: "intro" },
        });
      } else {
        const created = await sendJson(gamma, "/api/blocks", "POST", {
          parent_id: existing.pageId,
          content: intro,
          properties: { gsbSchemaBlock: "intro" },
        });
        introBlockId = created.id;
      }
      if (blockId) {
        const diagramBlock = await getJson(gamma, `/api/blocks/${encodeURIComponent(blockId)}`);
        await sendJson(gamma, `/api/blocks/${encodeURIComponent(blockId)}`, "PUT", {
          content: callout,
          properties: { ...(diagramBlock.properties || {}), gsbSchemaBlock: "diagram", gsbSchemaVersion: 1 },
        });
      } else {
        const created = await sendJson(gamma, "/api/blocks", "POST", {
          parent_id: existing.pageId,
          content: callout,
          properties: { gsbSchemaBlock: "diagram", gsbSchemaVersion: 1 },
        });
        blockId = created.id;
      }
      return { pageId: existing.pageId, blockId, introBlockId, title: keptTitle, meta };
    } catch (error) {
      if (!/404|not found|non trovat/i.test(String(error?.message || error))) throw error;
    }
  }

  const folderId = await ensureSchemaFolder(gamma);
  const savedTitle = await uniqueSchemaTitle(gamma, title);
  const page = await sendJson(gamma, "/api/pages", "POST", {
    title: savedTitle,
    folders: [folderId],
    properties: { gsbSchema: meta },
  });
  if (!page?.id) throw new Error("Gamma did not return the schema page.");
  const introBlock = await sendJson(gamma, "/api/blocks", "POST", {
    parent_id: page.id,
    content: intro,
    properties: { gsbSchemaBlock: "intro" },
  });
  const diagramBlock = await sendJson(gamma, "/api/blocks", "POST", {
    parent_id: page.id,
    content: callout,
    properties: { gsbSchemaBlock: "diagram", gsbSchemaVersion: 1 },
  });
  return { pageId: page.id, blockId: diagramBlock.id, introBlockId: introBlock.id, title: savedTitle, meta };
}

async function loadSavedSchemas(gamma, tree) {
  const ids = schemaFolderIds(tree);
  if (!ids.size) return [];
  const pages = (tree.pages || []).filter((page) => (page.properties?.folders || []).some((id) => ids.has(id)));
  const rows = await Promise.all(pages.map(async (page) => {
    try {
      const block = await getJson(gamma, `/api/blocks/${encodeURIComponent(page.id)}`);
      const meta = block?.properties?.gsbSchema;
      if (!meta || !meta.graph) return null;
      let sourcePageIds = Array.isArray(meta.sourcePageIds)
        ? meta.sourcePageIds.map((id) => String(id)).filter(Boolean)
        : [];
      if (!sourcePageIds.length) {
        try {
          const children = await childrenOf(gamma, page.id);
          const intro = children.find((child) => child?.properties?.gsbSchemaBlock === "intro") || children[0];
          sourcePageIds = schemaSourcePageIdsFromText(intro?.content || "");
        } catch (_) {
          sourcePageIds = [];
        }
      }
      return {
        pageId: page.id,
        title: titleOf(block, titleOf(page)),
        meta: { ...meta, sourcePageIds },
        updatedAt: block.updated_at || meta.createdAt || "",
      };
    } catch (_) {
      return null;
    }
  }));
  return rows
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

async function updateSchemaPage(gamma, pageId, options = {}) {
  const pageBlock = await getJson(gamma, `/api/blocks/${encodeURIComponent(pageId)}`);
  const currentMeta = pageBlock?.properties?.gsbSchema;
  if (!currentMeta || !currentMeta.graph) throw new Error("Schema not found on the page.");
  const nextGraph = options.graph || currentMeta.graph;
  if (!nextGraph || !Array.isArray(nextGraph.nodes)) throw new Error("The schema graph is not valid.");
  const nextStats = { ...(currentMeta.stats || {}), ...schemaGraphStats(nextGraph) };
  const nextMeta = {
    ...currentMeta,
    v: currentMeta.v || 1,
    graph: nextGraph,
    stats: nextStats,
    editedAt: new Date().toISOString(),
  };
  if (options.positions !== undefined) {
    const positions = pruneSchemaLayout(nextGraph, options.positions);
    if (Object.keys(positions).length) {
      nextMeta.layout = { ...(currentMeta.layout || {}), positions };
    } else {
      delete nextMeta.layout;
    }
  }
  await sendJson(gamma, `/api/blocks/${encodeURIComponent(pageId)}`, "PUT", {
    content: pageBlock.content || titleOf(pageBlock, currentMeta.title || "Schema"),
    properties: { ...(pageBlock.properties || {}), gsbSchema: nextMeta },
  });
  let diagramBlockId = "";
  if (options.renderDiagram !== false) {
    const children = await childrenOf(gamma, pageId);
    const diagram = children.find((child) => child?.properties?.gsbSchemaBlock === "diagram") || null;
    const callout = schemaCallout({
      graph: nextGraph,
      stats: nextStats,
      mermaid: renderMermaidFromGraph(nextGraph),
    });
    if (diagram) {
      const diagramBlock = await getJson(gamma, `/api/blocks/${encodeURIComponent(diagram.id)}`);
      await sendJson(gamma, `/api/blocks/${encodeURIComponent(diagram.id)}`, "PUT", {
        content: callout,
        properties: { ...(diagramBlock.properties || {}), gsbSchemaBlock: "diagram", gsbSchemaVersion: 1 },
      });
      diagramBlockId = diagram.id;
    } else {
      const created = await sendJson(gamma, "/api/blocks", "POST", {
        parent_id: pageId,
        content: callout,
        properties: { gsbSchemaBlock: "diagram", gsbSchemaVersion: 1 },
      });
      diagramBlockId = created.id;
    }
  }
  return { pageId, diagramBlockId, graph: nextGraph, stats: nextStats, meta: nextMeta };
}

async function saveSchemaGraph(gamma, pageId, graph, positions) {
  return updateSchemaPage(gamma, pageId, { graph, positions: positions || {}, renderDiagram: true });
}

async function saveSchemaLayout(gamma, pageId, positions) {
  return updateSchemaPage(gamma, pageId, { positions: positions || {}, renderDiagram: false });
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("Copy is not supported by this browser.");
}

function PagePicker({ React, pages, value, onChange, placeholder = "Choose a page…", disabled = false }) {
  const r = React.createElement;
  const [query, setQuery] = React.useState("");
  const needle = normalize(query);
  const filtered = needle
    ? pages.filter((p) => normalize(`${p.title} ${p.folderPath || ""} ${p.type || ""}`).includes(needle))
    : pages;
  const current = value || null;
  const currentInList = current && filtered.some((p) => p.id === current.id);
  return r("div", { className: "gsb-picker" },
    pages.length > 5 && r("input", {
      type: "search",
      className: "gsb-input",
      value: query,
      placeholder: "Filter by title, folder, or type…",
      "aria-label": "Filter pages",
      disabled,
      onChange: (e) => setQuery(e.target.value),
    }),
    r("select", {
      className: "gsb-select",
      value: current?.id || "",
      disabled,
      "aria-label": placeholder,
      onChange: (e) => onChange(pages.find((p) => p.id === e.target.value) || null),
    },
      r("option", { value: "" }, placeholder),
      !currentInList && current && r("option", { value: current.id }, current.optionLabel || current.title),
      filtered.map((p) => r("option", { key: p.id, value: p.id }, p.optionLabel || p.title))
    ),
    needle && filtered.length !== pages.length && r("div", { className: "gsb-hint" }, `${filtered.length} of ${pages.length} pages`)
  );
}

function SchemaOutline({ React, graph }) {
  const r = React.createElement;
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  if (!nodes.length) {
    return r("div", { className: "gsb-hint" }, "No structured data available for this schema.");
  }
  const byId = new Map(nodes.map((node) => [String(node.id), node]));
  const edgeByFrom = new Map();
  for (const edge of edges) {
    const from = String(edge.from);
    if (!edgeByFrom.has(from)) edgeByFrom.set(from, []);
    edgeByFrom.get(from).push(edge);
  }
  const groupLabels = new Map();
  for (const group of graph.groups || []) groupLabels.set(String(group.id), group.label || String(group.id));
  const grouped = new Map();
  for (const node of nodes) {
    const key = node.group && groupLabels.has(String(node.group)) ? String(node.group) : "__rest__";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(node);
  }
  const sections = [...grouped.entries()].map(([key, values]) => ({
    key,
    label: key === "__rest__" ? "Other concepts" : groupLabels.get(key),
    nodes: values,
  }));

  const branch = (node, ancestors, seen, asReference = false) => {
    const id = String(node.id);
    const label = r("span", {
      className: node.highlight ? "gsb-outline-node gsb-outline-hl" : "gsb-outline-node",
    }, node.label || id);
    if (asReference || ancestors.has(id) || seen.has(id)) {
      const groupKey = node.group ?? "__rest__";
      const groupName = groupKey === "__rest__" ? "Other concepts" : (groupLabels.get(groupKey) || "Other concepts");
      return r("span", {
        className: "gsb-outline-ref",
        title: `Concept in group ${groupName}`,
      }, label);
    }
    const outgoing = edgeByFrom.get(id) || [];
    if (!outgoing.length) return label;
    const next = new Set(ancestors);
    next.add(id);
    seen.add(id);
    return r("details", { className: "gsb-outline-details", open: true },
      r("summary", null, label),
      r("ul", { className: "gsb-outline-list" },
        outgoing.map((edge, index) => {
          const child = byId.get(String(edge.to));
          if (!child) return null;
          const sameGroup = (child.group ?? "__rest__") === (node.group ?? "__rest__");
          const reference = !sameGroup || seen.has(String(child.id)) || next.has(String(child.id));
          return r("li", { key: `${id}-${edge.to}-${index}` },
            edge.label ? r("span", { className: "gsb-outline-rel" }, edge.label) : null,
            branch(child, next, seen, reference)
          );
        })
      )
    );
  };

  return r("div", { className: "gsb-outline" },
    sections.map((section) => {
      const localIds = new Set(section.nodes.map((node) => String(node.id)));
      const incoming = new Set();
      for (const edge of edges) {
        if (localIds.has(String(edge.from)) && localIds.has(String(edge.to))) incoming.add(String(edge.to));
      }
      const localRoots = section.nodes.filter((node) => !incoming.has(String(node.id)));
      const starts = localRoots.length ? localRoots : section.nodes.slice(0, 1);
      const seen = new Set();
      return r("section", { className: "gsb-outline-group", key: section.key },
        r("h4", null, section.label),
        r("ul", { className: "gsb-outline-list" },
          starts.map((node) => r("li", { key: node.id }, branch(node, new Set(), seen)))
        )
      );
    })
  );
}

const MINDMAP_PALETTE = ["#6366f1", "#0ea5e9", "#14b8a6", "#f59e0b", "#ec4899", "#8b5cf6", "#84cc16"];
let mindmapMeasureContext = null;

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function measureMindmapText(text, font) {
  if (typeof document !== "undefined") {
    try {
      if (!mindmapMeasureContext) {
        mindmapMeasureContext = document.createElement("canvas").getContext("2d");
      }
      if (mindmapMeasureContext) {
        mindmapMeasureContext.font = font;
        return mindmapMeasureContext.measureText(String(text || "")).width;
      }
    } catch (_) {
      // Fall through to the approximation below.
    }
  }
  return String(text || "").length * 7;
}

function mindmapTextLines(text, font, maxWidth) {
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length) return ["—"];
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (!current || measureMindmapText(candidate, font) <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : ["—"];
}

function mindmapNodeBox(node, isRoot) {
  const width = isRoot ? 246 : 208;
  const font = isRoot
    ? '700 14px "Inter Variable", Inter, system-ui, -apple-system, "Segoe UI", sans-serif'
    : '600 12.5px "Inter Variable", Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  const lines = mindmapTextLines(node?.label, font, width - 34);
  const lineHeight = isRoot ? 19 : 16;
  const height = Math.max(isRoot ? 43 : 36, lines.length * lineHeight + (isRoot ? 18 : 16));
  return { width, height };
}

function buildMindmapModel(graph) {
  const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
  const nodes = rawNodes.map((node) => ({ ...node, id: String(node.id) }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = rawEdges
    .map((edge, index) => ({
      from: String(edge.from),
      to: String(edge.to),
      label: String(edge.label || ""),
      index,
    }))
    .filter((edge) => byId.has(edge.from) && byId.has(edge.to));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    outgoing.get(edge.from).push(edge);
    incoming.get(edge.to).push(edge);
  }

  const reachableFrom = (start) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const id = queue.shift();
      for (const edge of outgoing.get(id) || []) {
        if (!seen.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return seen;
  };

  const rootCandidates = nodes
    .filter((node) => (incoming.get(node.id) || []).length === 0)
    .map((node) => node.id);
  let rootId = null;
  let virtualRoot = false;
  if (rootCandidates.length === 1 && reachableFrom(rootCandidates[0]).size === nodes.length) {
    rootId = rootCandidates[0];
  } else {
    virtualRoot = true;
    rootId = "__root__";
  }

  const children = new Map(nodes.map((node) => [node.id, []]));
  if (virtualRoot) children.set("__root__", []);
  const visited = new Set();
  const queue = [];
  const mark = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    queue.push(id);
  };

  if (virtualRoot) {
    const seeds = rootCandidates.length ? rootCandidates : nodes.map((node) => node.id);
    for (const id of seeds) {
      if (!byId.has(id)) continue;
      children.get("__root__").push({ to: id, label: "" });
      mark(id);
    }
  } else {
    mark(rootId);
  }

  while (queue.length) {
    const id = queue.shift();
    for (const edge of outgoing.get(id) || []) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      children.get(id).push({ to: edge.to, label: edge.label, index: edge.index });
      queue.push(edge.to);
    }
  }

  // Attach each remaining component, including cycles disconnected from the roots.
  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    children.get(rootId).push({ to: node.id, label: "" });
    mark(node.id);
    while (queue.length) {
      const id = queue.shift();
      for (const edge of outgoing.get(id) || []) {
        if (visited.has(edge.to)) continue;
        mark(edge.to);
        children.get(id).push({ to: edge.to, label: edge.label, index: edge.index });
      }
    }
  }

  const allNodes = virtualRoot
    ? [{ id: "__root__", label: graph?.title || "Schema", group: "__root__", highlight: false, synthetic: true }, ...nodes]
    : nodes;
  const nodeMap = new Map(allNodes.map((node) => [node.id, node]));

  const usedEdges = new Set();
  for (const [parentId, entries] of children) {
    for (const entry of entries) {
      if (parentId === "__root__" && !entry.label) continue;
      usedEdges.add(entry.index);
    }
  }
  const crossLinks = edges.filter((edge) => !usedEdges.has(edge.index));

  const groups = (Array.isArray(graph?.groups) ? graph.groups : []).map((group, index) => ({
    id: String(group.id),
    label: String(group.label || group.id),
    color: MINDMAP_PALETTE[index % MINDMAP_PALETTE.length],
  }));
  const groupColor = new Map(groups.map((group) => [group.id, group.color]));
  const groupLabel = new Map(groups.map((group) => [group.id, group.label]));
  const groupForNode = (node) => {
    const id = node?.group != null ? String(node.group) : "";
    return id || "__extra__";
  };
  const colorForNode = (node) => {
    if (node?.synthetic) return MINDMAP_PALETTE[0];
    return groupColor.get(groupForNode(node)) || "#64748b";
  };

  const descendantMemo = new Map();
  const descendantCount = (id) => {
    if (descendantMemo.has(id)) return descendantMemo.get(id);
    let total = 0;
    for (const child of children.get(id) || []) {
      total += 1 + descendantCount(child.to);
    }
    descendantMemo.set(id, total);
    return total;
  };

  return {
    nodes,
    byId,
    nodeMap,
    edges,
    children,
    rootId,
    virtualRoot,
    crossLinks,
    groups,
    groupLabel,
    groupForNode,
    colorForNode,
    descendantCount,
  };
}

function mindmapLayout(model, collapsed, manualPositions = {}) {
  const positions = new Map();
  const sizes = new Map();
  const H_GAP = 78;
  const V_GAP = 18;

  const childrenOf = (id) => (collapsed.has(id) ? [] : (model.children.get(id) || []));
  const sizeOf = (id) => {
    if (!sizes.has(id)) {
      const node = model.nodeMap.get(id) || { id, label: id };
      sizes.set(id, mindmapNodeBox(node, id === model.rootId));
    }
    return sizes.get(id);
  };

  let cursorY = 0;
  let maxX = 0;
  let maxY = 0;
  const place = (id, depth) => {
    const size = sizeOf(id);
    const kids = childrenOf(id);
    let centerY;
    if (!kids.length) {
      centerY = cursorY + size.height / 2;
      cursorY += size.height + V_GAP;
    } else {
      const childCenters = kids.map((entry) => place(entry.to, depth + 1));
      centerY = (childCenters[0] + childCenters[childCenters.length - 1]) / 2;
    }
    const rootWidth = 246;
    const normalWidth = 208;
    let x = depth === 0
      ? 0
      : rootWidth + H_GAP + (depth - 1) * (normalWidth + H_GAP);
    let y = centerY - size.height / 2;
    const manual = manualPositions?.[id];
    if (manual) {
      const manualX = Number(manual.x);
      const manualY = Number(manual.y);
      if (Number.isFinite(manualX)) x = Math.max(0, manualX);
      if (Number.isFinite(manualY)) y = Math.max(0, manualY);
    }
    positions.set(id, {
      id,
      x,
      y,
      width: size.width,
      height: size.height,
      depth,
    });
    maxX = Math.max(maxX, x + size.width);
    maxY = Math.max(maxY, y + size.height);
    return centerY;
  };

  if (!model.nodeMap.has(model.rootId)) {
    return { nodes: [], edges: [], crossEdges: [], width: 0, height: 0 };
  }
  place(model.rootId, 0);

  const makeEdge = (parentId, entry, cross = false) => {
    const parent = positions.get(parentId);
    const child = positions.get(entry.to);
    if (!parent || !child) return null;
    const parentNode = model.nodeMap.get(parentId);
    const fromX = parent.x + parent.width;
    const fromY = parent.y + parent.height / 2;
    const toX = child.x;
    const toY = child.y + child.height / 2;
    const parallel = model.edges.filter((edge) => edge.from === parentId && edge.to === entry.to);
    const parallelIndex = parallel.findIndex((edge) => edge.index === entry.index);
    const bend = parallel.length > 1 && parallelIndex >= 0
      ? (parallelIndex - (parallel.length - 1) / 2) * 32 : 0;
    return {
      id: `${parentId}->${entry.to}${cross ? "-cross" : ""}-${entry.index ?? ""}`,
      from: parentId,
      to: entry.to,
      label: entry.label || "",
      cross,
      color: model.colorForNode(parentNode),
      x1: fromX,
      y1: fromY,
      x2: toX,
      y2: toY,
      labelX: (fromX + toX) / 2,
      labelY: (fromY + toY) / 2 + bend,
      bend,
    };
  };

  const nodes = [];
  for (const node of model.nodeMap.values()) {
    const position = positions.get(node.id);
    if (!position) continue;
    const groupId = model.groupForNode(node);
    const childCount = (model.children.get(node.id) || []).length;
    nodes.push({
      ...node,
      ...position,
      groupId,
      groupLabel: model.groupLabel.get(groupId) || "Other concepts",
      color: model.colorForNode(node),
      isRoot: node.id === model.rootId,
      collapsed: collapsed.has(node.id) && childCount > 0,
      childCount,
      descendantCount: model.descendantCount(node.id),
    });
  }

  const edges = [];
  for (const [parentId, entries] of model.children) {
    if (!positions.has(parentId)) continue;
    for (const entry of entries) {
      const edge = makeEdge(parentId, entry, false);
      if (edge) edges.push(edge);
    }
  }
  const crossEdges = model.crossLinks
    .map((edge) => makeEdge(edge.from, { to: edge.to, label: edge.label, index: edge.index }, true))
    .filter(Boolean);
  const height = Math.max(cursorY > 0 ? cursorY - V_GAP : 0, maxY);

  return { nodes, edges, crossEdges, width: maxX, height };
}

function mindmapPath(edge) {
  const midX = (edge.x1 + edge.x2) / 2;
  const bend = (edge.bend || 0) * 4 / 3;
  return `M ${edge.x1} ${edge.y1} C ${midX} ${edge.y1 + bend}, ${midX} ${edge.y2 + bend}, ${edge.x2} ${edge.y2}`;
}

function readCollapsedState(key) {
  try {
    if (typeof localStorage === "undefined") return new Set();
    const raw = localStorage.getItem(key);
    const values = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(values) ? values.map(String) : []);
  } catch (_) {
    return new Set();
  }
}

function SchemaMindmap({
  React,
  graph,
  title,
  pageId,
  schemaKey,
  positions,
  onClose,
  onOpenPage,
  onSaveGraph,
  onDirtyChange,
  embedded = false,
}) {
  const r = React.createElement;
  const storageKey = `gsb-mindmap-collapsed:${schemaKey || pageId || title || "schema"}`;
  const [draftGraph, setDraftGraph] = React.useState(graph);
  const [manualPositions, setManualPositions] = React.useState(() => ({ ...(positions || {}) }));
  const [collapsed, setCollapsed] = React.useState(() => readCollapsedState(storageKey));
  const [showRelations, setShowRelations] = React.useState(() => (graph?.nodes?.length || 0) <= 24);
  const [editing, setEditing] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState("");
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [mapError, setMapError] = React.useState("");
  const [mapNotice, setMapNotice] = React.useState("");
  const [newLabel, setNewLabel] = React.useState("");
  const [newRelation, setNewRelation] = React.useState("comprende");
  const [linkTargets, setLinkTargets] = React.useState([]);
  const [linkSearch, setLinkSearch] = React.useState("");
  const [editorMode, setEditorMode] = React.useState("rename");
  const [history, setHistory] = React.useState([]);
  const savedDraftRef = React.useRef({ graph, positions: { ...(positions || {}) } });
  const arrowId = "gsb-arrow-" + React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [nodeDragging, setNodeDragging] = React.useState(false);
  const [scale, setScale] = React.useState(1);
  const [pan, setPan] = React.useState({ x: 0, y: 0 });
  const [dragging, setDragging] = React.useState(false);
  const viewportRef = React.useRef(null);
  const transformRef = React.useRef({ scale: 1, pan: { x: 0, y: 0 } });
  const dragRef = React.useRef(null);
  const nodeDragRef = React.useRef(null);
  const suppressClickRef = React.useRef(false);
  const didFitRef = React.useRef(false);
  const fitAfterLayoutRef = React.useRef(false);
  const model = React.useMemo(() => buildMindmapModel(draftGraph), [draftGraph]);
  const layout = React.useMemo(
    () => mindmapLayout(model, collapsed, manualPositions),
    [model, collapsed, manualPositions]
  );
  const canEdit = Boolean(pageId && onSaveGraph);
  const selectedNode = selectedId ? model.nodeMap.get(selectedId) : null;
  const selectedIsRoot = Boolean(selectedNode && selectedId === model.rootId);
  const parentId = [...model.children.entries()].find(([id, entries]) => (
    model.byId.has(id) && entries.some((entry) => entry.to === selectedId)
  ))?.[0] || "";
  const selectedParent = model.byId.get(parentId);
  const incomingLinks = (draftGraph.edges || []).map((edge, index) => ({ ...edge, index }))
    .filter((edge) => String(edge.to) === selectedId);
  const outgoingLinks = (draftGraph.edges || []).map((edge, index) => ({ ...edge, index }))
    .filter((edge) => String(edge.from) === selectedId);
  const targetNodes = model.nodes.filter((node) => node.id !== selectedId
    && normalize(node.label).includes(normalize(linkSearch)));

  const rememberEdit = (kind = "change") => {
    setHistory((previous) => {
      // A label typed in one session is one undo step, not one per character.
      if (kind.startsWith("rename:") && previous.at(-1)?.kind === kind) return previous;
      return [...previous.slice(-39), { graph: draftGraph, positions: manualPositions, selectedId, kind }];
    });
  };

  const undoEdit = () => {
    if (saving || !history.length) return;
    const previous = history[history.length - 1];
    setDraftGraph(previous.graph);
    setManualPositions(previous.positions);
    setSelectedId(previous.selectedId);
    setHistory((entries) => entries.slice(0, -1));
    setLinkTargets([]);
    setCollapsed(new Set());
    setDirty(JSON.stringify(previous.graph) !== JSON.stringify(savedDraftRef.current.graph)
      || JSON.stringify(previous.positions) !== JSON.stringify(savedDraftRef.current.positions));
    setMapError("");
    setMapNotice("Last change undone.");
    fitAfterLayoutRef.current = true;
  };

  React.useEffect(() => {
    setDraftGraph(graph);
    setManualPositions({ ...(positions || {}) });
    setCollapsed(readCollapsedState(storageKey));
    setShowRelations((graph?.nodes?.length || 0) <= 24);
    setEditing(false);
    setEditorMode("rename");
    setHistory([]);
    setSelectedId("");
    setDirty(false);
    setMapError("");
    setMapNotice("");
    setNewLabel("");
    setNewRelation("comprende");
    setLinkTargets([]);
    setLinkSearch("");
    savedDraftRef.current = { graph, positions: { ...(positions || {}) } };
    setNodeDragging(false);
    nodeDragRef.current = null;
    didFitRef.current = false;
    fitAfterLayoutRef.current = true;
  }, [schemaKey, pageId]);

  React.useEffect(() => {
    if (selectedId && !model.nodeMap.has(selectedId)) setSelectedId("");
  }, [model, selectedId]);

  React.useEffect(() => {
    setLinkTargets([]);
    setLinkSearch("");
  }, [selectedId]);

  React.useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  React.useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  React.useEffect(() => {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(storageKey, JSON.stringify([...collapsed]));
      }
    } catch (_) {
      // A private or storage-restricted browser can still use the map.
    }
  }, [collapsed, storageKey]);

  React.useEffect(() => {
    transformRef.current = { scale, pan };
  }, [scale, pan]);

  const fitView = React.useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || !layout.width || !layout.height) return;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (!width || !height) return;
    const padding = width < 600 ? 28 : 64;
    const nextScale = clampNumber(
      Math.min(1.15, (width - padding * 2) / layout.width, (height - padding * 2) / layout.height),
      0.1,
      2.5
    );
    setScale(nextScale);
    setPan({ x: (width - layout.width * nextScale) / 2, y: (height - layout.height * nextScale) / 2 });
  }, [layout]);

  React.useEffect(() => {
    if (!layout.width || !layout.height) return undefined;
    if (didFitRef.current && !fitAfterLayoutRef.current) return undefined;
    didFitRef.current = true;
    fitAfterLayoutRef.current = false;
    const frame = window.requestAnimationFrame(() => fitView());
    return () => window.cancelAnimationFrame(frame);
  }, [fitView, layout]);

  // Opening the editor or resizing the window changes the available map area.
  const fitViewRef = React.useRef(fitView);
  fitViewRef.current = fitView;
  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return undefined;
    let frame;
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => fitViewRef.current());
    });
    observer.observe(viewport);
    return () => { observer.disconnect(); window.cancelAnimationFrame(frame); };
  }, []);

  const zoomAt = React.useCallback((factor, clientX, clientY) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const current = transformRef.current;
    const nextScale = clampNumber(current.scale * factor, 0.1, 2.5);
    const ratio = nextScale / current.scale;
    const nextPan = {
      x: px - (px - current.pan.x) * ratio,
      y: py - (py - current.pan.y) * ratio,
    };
    transformRef.current = { scale: nextScale, pan: nextPan };
    setScale(nextScale);
    setPan(nextPan);
  }, []);

  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      const factor = clampNumber(Math.exp(-event.deltaY * 0.0015), 0.8, 1.2);
      zoomAt(factor, event.clientX, event.clientY);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const requestClose = React.useCallback(() => {
    if (!onClose) return;
    if (dirty && typeof window !== "undefined" && typeof window.confirm === "function") {
      if (!window.confirm("There are unsaved changes. Close the map anyway?")) return;
    }
    onClose();
  }, [dirty, onClose]);

  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (embedded) {
        setSelectedId("");
        setEditing(false);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [requestClose, embedded]);

  const zoomBy = (factor) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  const toggleNode = (id) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandAll = () => {
    fitAfterLayoutRef.current = true;
    setCollapsed(new Set());
  };

  const collapseAll = () => {
    fitAfterLayoutRef.current = true;
    setCollapsed(new Set(
      [...model.children.entries()]
        .filter(([, entries]) => entries.length > 0)
        .map(([id]) => id)
    ));
  };

  const visibleDescendantIds = (id) => {
    const out = [];
    const visit = (current) => {
      if (!model.nodeMap.get(current)) return;
      out.push(current);
      if (collapsed.has(current)) return;
      for (const entry of model.children.get(current) || []) visit(entry.to);
    };
    visit(id);
    return out;
  };

  const handlePointerDown = (event) => {
    if (nodeDragRef.current) return;
    if (event.target?.closest?.(".gsb-map-node")) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      pan: { ...pan },
    };
    viewport.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };

  const startNodeDrag = (event, node) => {
    if (!editing || !canEdit || saving || node.synthetic || editorMode === "connect" || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    suppressClickRef.current = false;
    const byId = new Map(layout.nodes.map((item) => [String(item.id), item]));
    const ids = visibleDescendantIds(String(node.id));
    const starts = {};
    for (const id of ids) {
      const item = byId.get(id);
      if (item) starts[id] = { x: item.x, y: item.y };
    }
    nodeDragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      starts,
      moved: false,
      element: event.currentTarget,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setNodeDragging(true);
  };

  const handlePointerMove = (event) => {
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === event.pointerId) {
      const dx = event.clientX - nodeDrag.x;
      const dy = event.clientY - nodeDrag.y;
      if (!nodeDrag.moved && Math.hypot(dx, dy) < 4) return;
      if (!nodeDrag.moved) rememberEdit("move");
      nodeDrag.moved = true;
      const zoom = transformRef.current.scale || 1;
      const moved = {};
      for (const [id, start] of Object.entries(nodeDrag.starts)) {
        moved[id] = { x: start.x + dx / zoom, y: start.y + dy / zoom };
      }
      setManualPositions((previous) => ({ ...previous, ...moved }));
      setDirty(true);
      setMapNotice("");
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPan({
      x: drag.pan.x + event.clientX - drag.x,
      y: drag.pan.y + event.clientY - drag.y,
    });
  };

  const stopDragging = (event) => {
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === event.pointerId) {
      if (nodeDrag.moved) {
        suppressClickRef.current = true;
        window.setTimeout(() => { suppressClickRef.current = false; }, 80);
        setDirty(true);
      }
      nodeDragRef.current = null;
      setNodeDragging(false);
      nodeDrag.element?.releasePointerCapture?.(event.pointerId);
      return;
    }
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    viewportRef.current?.releasePointerCapture?.(event.pointerId);
  };

  const renameSelected = (value) => {
    if (!selectedId || selectedNode?.synthetic || saving) return;
    rememberEdit(`rename:${selectedId}`);
    setDraftGraph((previous) => ({
      ...previous,
      nodes: (previous.nodes || []).map((node) => (
        String(node.id) === String(selectedId) ? { ...node, label: value } : node
      )),
    }));
    setDirty(true);
    setMapNotice("");
  };

  const addChild = () => {
    if (!selectedId || !selectedNode || selectedNode.synthetic || saving) return;
    const label = newLabel.trim();
    if (!label) {
      setMapError("Enter a label for the new child node.");
      return;
    }
    rememberEdit("add");
    const id = uniqueSchemaNodeId(draftGraph);
    const groups = new Set((draftGraph.groups || []).map((group) => String(group.id)));
    const group = selectedNode.group && groups.has(String(selectedNode.group)) ? selectedNode.group : "";
    const nextNode = { id, label: label.slice(0, 120) };
    if (group) nextNode.group = group;
    setDraftGraph((previous) => ({
      ...previous,
      nodes: [...(previous.nodes || []), nextNode],
      edges: [
        ...(previous.edges || []),
        { from: selectedId, to: id, label: newRelation.trim() || "comprende" },
      ],
    }));
    setCollapsed((previous) => {
      if (!previous.has(selectedId)) return previous;
      const next = new Set(previous);
      next.delete(selectedId);
      return next;
    });
    setSelectedId(id);
    setNewLabel("");
    setNewRelation("comprende");
    setDirty(true);
    setMapError("");
    setMapNotice("");
    fitAfterLayoutRef.current = true;
  };

  const toggleLinkTarget = (id) => {
    if (saving || id === selectedId || !model.byId.has(id)) return;
    setLinkTargets((previous) => previous.includes(id)
      ? previous.filter((item) => item !== id) : [...previous, id]);
    setMapError("");
  };

  const selectMapNode = (node) => {
    if (saving) return;
    if (node.synthetic) {
      setMapNotice("This is the map title. Choose a concept to edit or connect it.");
      return;
    }
    if (editorMode === "connect" && selectedId && node.id !== selectedId) {
      toggleLinkTarget(String(node.id));
      return;
    }
    setSelectedId(String(node.id));
    setMapError("");
  };

  const addLink = () => {
    if (saving || !linkTargets.length) return;
    try {
      const result = connectSchemaNodes(draftGraph, selectedId, linkTargets, newRelation);
      if (!result.added) throw new Error("These connections already exist with this relation.");
      rememberEdit("connect");
      setDraftGraph(result.graph);
      setCollapsed(new Set());
      setShowRelations(true);
      setLinkTargets([]);
      setDirty(true);
      setMapError("");
      setMapNotice(`${result.added} connection${result.added === 1 ? "" : "s"} added. Save changes to keep them.`);
      fitAfterLayoutRef.current = true;
    } catch (error) {
      setMapError(error.message);
    }
  };

  const detachFromParent = () => {
    if (saving || !parentId || !selectedId) return;
    const result = detachSchemaNode(draftGraph, parentId, selectedId);
    if (!result.removed) return;
    rememberEdit("detach");
    setDraftGraph(result.graph);
    setCollapsed(new Set());
    setDirty(true);
    setMapError("");
    setMapNotice(`Detached from ${selectedParent.label || parentId}. The concept and its children are kept.`);
    fitAfterLayoutRef.current = true;
  };

  const removeConnection = (index) => {
    if (saving) return;
    rememberEdit("disconnect");
    setDraftGraph(removeSchemaRelation(draftGraph, index));
    setCollapsed(new Set());
    setDirty(true);
    setMapError("");
    setMapNotice("Connection removed. Both concepts are kept.");
    fitAfterLayoutRef.current = true;
  };

  const autoArrange = () => {
    if (saving || !Object.keys(manualPositions).length) return;
    rememberEdit("arrange");
    setManualPositions({});
    setDirty(true);
    fitAfterLayoutRef.current = true;
  };

  const discardChanges = () => {
    if (!window.confirm("Discard your unsaved changes?")) return;
    setHistory([]);
    setDraftGraph(savedDraftRef.current.graph);
    setManualPositions({ ...savedDraftRef.current.positions });
    setDirty(false);
    setSelectedId("");
    setLinkTargets([]);
    setMapError("");
    setMapNotice("Changes discarded.");
    fitAfterLayoutRef.current = true;
  };

  const deleteSelected = () => {
    if (!selectedId || !selectedNode || saving) return;
    if (selectedIsRoot) {
      setMapError("The schema root cannot be deleted.");
      return;
    }
    const removed = new Set([String(selectedId)]);
    const stack = [String(selectedId)];
    while (stack.length) {
      const current = stack.pop();
      // Follow only the tree structure: a cross-link to a concept outside the
      // branch must not delete that concept.
      for (const child of model.children.get(current) || []) {
        const to = String(child.to);
        if (!removed.has(to)) {
          removed.add(to);
          stack.push(to);
        }
      }
    }
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      const extra = removed.size - 1;
      const message = extra > 0
        ? `Delete the node and ${extra} child nodes?`
        : "Delete this node?";
      if (!window.confirm(message)) return;
    }
    rememberEdit("delete");
    setDraftGraph((previous) => {
      const nodes = (previous.nodes || []).filter((node) => !removed.has(String(node.id)));
      const edges = (previous.edges || []).filter((edge) => (
        !removed.has(String(edge.from)) && !removed.has(String(edge.to))
      ));
      const usedGroups = new Set(nodes.map((node) => String(node.group || "")).filter(Boolean));
      const groups = (previous.groups || []).filter((group) => usedGroups.has(String(group.id)));
      return { ...previous, nodes, edges, groups };
    });
    setManualPositions((previous) => {
      const next = { ...previous };
      for (const id of removed) delete next[id];
      return next;
    });
    setSelectedId("");
    setDirty(true);
    setMapError("");
    setMapNotice("");
  };

  const saveChanges = async () => {
    if (!canEdit || saving) return;
    setSaving(true);
    setMapError("");
    setMapNotice("");
    try {
      const saved = await onSaveGraph(draftGraph, manualPositions);
      const nextGraph = saved?.graph || draftGraph;
      setDraftGraph(nextGraph);
      const nextPositions = saved?.meta?.layout?.positions;
      setManualPositions(nextPositions && typeof nextPositions === "object" ? { ...nextPositions } : {});
      savedDraftRef.current = { graph: nextGraph, positions: { ...(nextPositions || {}) } };
      setHistory([]);
      setDirty(false);
      setMapNotice("Changes saved.");
    } catch (error) {
      setMapError(error?.message || String(error));
    } finally {
      setSaving(false);
    }
  };

  const openPage = () => {
    if (!onOpenPage || !pageId) return;
    if (dirty && typeof window !== "undefined" && typeof window.confirm === "function") {
      if (!window.confirm("There are unsaved changes. Open the page anyway?")) return;
    }
    onOpenPage(pageId);
  };

  const visibleEdges = layout.edges;
  const crossEdges = layout.crossEdges;

  const viewport = !layout.nodes.length
    ? r("div", { className: "gsb-map-empty" }, "This schema has no nodes to show.")
    : r("div", {
      className: "gsb-map-viewport" + ((dragging || nodeDragging) ? " is-dragging" : ""),
      ref: viewportRef,
      role: "application",
      "aria-label": "Interactive concept map. Click a node to collapse or expand the branch.",
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: stopDragging,
      onPointerCancel: stopDragging,
      onDoubleClick: (event) => {
        if (!event.target?.closest?.(".gsb-map-node")) fitView();
      },
    },
      r("div", {
        className: "gsb-map-canvas",
        style: {
          width: `${layout.width}px`,
          height: `${layout.height}px`,
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
        },
      },
        r("svg", {
          className: "gsb-map-edges",
          width: layout.width,
          height: layout.height,
          viewBox: `0 0 ${layout.width} ${layout.height}`,
          "aria-hidden": "true",
        },
          r("defs", null, r("marker", {
            id: arrowId, viewBox: "0 0 10 10", refX: 9, refY: 5,
            markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse",
          }, r("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "context-stroke" }))),
          visibleEdges.map((edge) => r("path", {
            key: edge.id,
            d: mindmapPath(edge),
            className: "gsb-map-edge",
            markerEnd: edge.from === "__root__" ? undefined : `url(#${arrowId})`,
            stroke: edge.color,
          })),
          crossEdges.map((edge) => r("path", {
            key: edge.id,
            d: mindmapPath(edge),
            className: "gsb-map-edge gsb-map-edge-cross",
            markerEnd: `url(#${arrowId})`,
            stroke: edge.color,
          }))
        ),
        showRelations && visibleEdges.concat(crossEdges).map((edge) => (
          edge.label ? r("div", {
            key: `${edge.id}-label`,
            className: "gsb-map-rel" + (edge.cross ? " is-cross" : ""),
            style: { left: `${edge.labelX}px`, top: `${edge.labelY}px` },
          }, edge.label) : null
        )),
        layout.nodes.map((node) => {
          const canToggle = node.childCount > 0;
          const selected = String(node.id) === String(selectedId);
          const className = "gsb-map-node"
            + (node.isRoot ? " is-root" : "")
            + (node.highlight ? " is-highlight" : "")
            + (node.collapsed ? " is-collapsed" : "")
            + (canToggle ? " is-toggleable" : "")
            + (editing ? " is-editing" : "")
            + (selected ? " is-selected" : "")
            + (linkTargets.includes(String(node.id)) ? " is-link-target" : "");
          const shared = {
            key: node.id,
            className,
            style: {
              left: `${node.x}px`,
              top: `${node.y}px`,
              width: `${node.width}px`,
              height: `${node.height}px`,
              borderColor: node.color,
            },
            "data-node-id": node.id,
          };
          const content = [
            r("span", { className: "gsb-map-node-label", key: "label" }, node.label || node.id),
            canToggle && r("span", {
              className: "gsb-map-node-toggle",
              key: "toggle",
              "aria-hidden": "true",
            }, node.collapsed ? `+${node.descendantCount}` : "−"),
          ];
          if (editing) {
            return r("div", {
              ...shared,
              role: "button",
              tabIndex: 0,
              "aria-label": `Node ${node.label || node.id}`,
              title: node.synthetic ? "Map title: choose a concept to connect nodes" : editorMode === "connect" ? "Choose a source, then click destination nodes" : "Select to edit, drag to move",
              "aria-pressed": selected || linkTargets.includes(String(node.id)),
              onClick: () => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                selectMapNode(node);
              },
              onKeyDown: (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  selectMapNode(node);
                }
              },
              onPointerDown: (event) => startNodeDrag(event, node),
            }, content);
          }
          if (!canToggle) return r("div", shared, content);
          return r("button", {
            ...shared,
            type: "button",
            "aria-expanded": !node.collapsed,
            title: node.collapsed
              ? `Expand branch (${node.descendantCount} hidden nodes)`
              : "Collapse branch",
            onClick: () => toggleNode(node.id),
          }, content);
        })
      )
    );

  const connectionList = (links, incoming) => r("section", { className: "gsb-connections-section" },
    r("h4", null, `${incoming ? "Incoming" : "Outgoing"} connections`, r("span", { className: "gsb-count" }, links.length)),
    !links.length && r("p", { className: "gsb-hint" }, incoming ? "No incoming connections." : "No outgoing connections."),
    links.map((edge) => {
      const from = model.byId.get(String(edge.from))?.label || edge.from;
      const to = model.byId.get(String(edge.to))?.label || edge.to;
      return r("div", { key: edge.index, className: "gsb-connection-row" },
        r("div", { className: "gsb-connection-copy" },
          r("strong", null, incoming ? from : to),
          r("span", null, incoming ? `${edge.label || "connects to"} → ${to}` : `${from} → ${edge.label || "connects to"}`),
          incoming && String(edge.from) === parentId && r("span", { className: "gsb-parent-badge" }, "Parent in this map")
        ),
        r("button", { type: "button", className: "gsb-btn gsb-btn-sm gsb-unlink",
          "aria-label": `Remove connection ${from} → ${to}: ${edge.label || "unlabelled"}`,
          title: "Remove only this connection; keep both concepts",
          onClick: () => removeConnection(edge.index),
        }, "Remove")
      );
    })
  );

  const editorPanel = editing && r("aside", { className: "gsb-map-editor", "aria-label": "Map editor" },
    r("div", { className: "gsb-editor-header" },
      r("label", { className: "gsb-field gsb-editor-source" },
        r("span", { className: "gsb-field-label" }, editorMode === "connect" ? "Starting concept" : "Selected concept"),
        r("select", {
          className: "gsb-select", value: selectedId, "aria-label": "Selected concept", disabled: saving,
          onChange: (event) => { setSelectedId(event.target.value); setMapError(""); setMapNotice(""); },
        },
          r("option", { value: "" }, "Click a concept or choose here…"),
          model.nodes.map((node) => r("option", { key: node.id, value: node.id }, node.label || node.id))
        )
      ),
      r("div", { className: "gsb-editor-modes", role: "group", "aria-label": "Edit action" },
        [["rename", "Concept"], ["connect", "Connect"], ["links", "Links"], ["child", "Add"]].map(([value, label]) =>
          r("button", {
            key: value, type: "button", className: "gsb-editor-mode" + (editorMode === value ? " is-active" : ""),
            disabled: saving, "aria-pressed": editorMode === value,
            onClick: () => { setEditorMode(value); setLinkTargets([]); setMapError(""); setMapNotice(""); },
          }, label))
      )
    ),
    r("div", { className: "gsb-editor-body" },
      r("fieldset", { className: "gsb-editor-fields", disabled: saving },
        !selectedNode && r("div", { className: "gsb-editor-empty" },
          r("strong", null, "Select a concept"),
          r("p", null, "Click a node on the map or choose one above to edit its label, connect it, or detach it from its parent.")
        ),
        selectedNode && editorMode === "rename" && r(React.Fragment, null,
          r("label", { className: "gsb-field" },
            r("span", { className: "gsb-field-label" }, "Concept label"),
            r("input", { className: "gsb-input", value: selectedNode.label || "", maxLength: 120,
              onChange: (event) => renameSelected(event.target.value) })
          ),
          r("div", { className: "gsb-parent-card" },
            r("span", { className: "gsb-field-label" }, "Parent in this map"),
            r("strong", null, selectedParent ? selectedParent.label : "Top-level concept"),
            selectedParent && r("button", { type: "button", className: "gsb-btn gsb-btn-sm", onClick: detachFromParent }, "Detach from parent"),
            r("span", { className: "gsb-hint" }, selectedParent
              ? "Keeps this concept and its children. Other connections are preserved."
              : "This concept is not nested under another concept in the map.")
          ),
          r("button", { type: "button", className: "gsb-btn", onClick: () => setEditorMode("links") },
            `Manage connections (${incomingLinks.length + outgoingLinks.length})`),
          r("p", { className: "gsb-hint" }, "Drag a concept to move its visible branch."),
          r("details", { className: "gsb-danger-disclosure" },
            r("summary", null, "Delete…"),
            r("p", { className: "gsb-hint" }, "Deletes the concept and its child nodes. To keep them, use Detach from parent."),
            r("button", { type: "button", className: "gsb-btn gsb-map-delete", disabled: selectedIsRoot,
              onClick: deleteSelected }, "Delete concept and branch")
          )
        ),
        selectedNode && editorMode === "connect" && r(React.Fragment, null,
          r("p", { className: "gsb-hint" }, "Choose destinations below or click them on the map."),
          r("label", { className: "gsb-field" },
            r("span", { className: "gsb-field-label" }, "Relation"),
            r("input", { className: "gsb-input", value: newRelation, maxLength: 80,
              onChange: (event) => setNewRelation(event.target.value), placeholder: "e.g. comprende" })
          ),
          r("input", { type: "search", className: "gsb-input", value: linkSearch,
            "aria-label": "Search destination concepts", placeholder: "Search concepts…",
            onChange: (event) => setLinkSearch(event.target.value) }),
          r("div", { className: "gsb-link-targets", role: "group", "aria-label": "Destination concepts" },
            !targetNodes.length && r("p", { className: "gsb-hint" }, "No matching concepts."),
            targetNodes.map((node) => r("label", { key: node.id, className: "gsb-check" },
              r("input", { type: "checkbox", checked: linkTargets.includes(node.id), onChange: () => toggleLinkTarget(node.id) }),
              r("span", null, node.label || node.id)
            ))
          )
        ),
        selectedNode && editorMode === "links" && r(React.Fragment, null,
          r("p", { className: "gsb-hint" }, "Remove a connection to separate concepts. No nodes are deleted."),
          connectionList(incomingLinks, true),
          connectionList(outgoingLinks, false)
        ),
        selectedNode && editorMode === "child" && r(React.Fragment, null,
          r("p", { className: "gsb-hint" }, `Add a child to ${selectedNode.label || selectedId}.`),
          r("label", { className: "gsb-field" },
            r("span", { className: "gsb-field-label" }, "New concept"),
            r("input", { className: "gsb-input", value: newLabel, maxLength: 120,
              placeholder: "Concept label", onChange: (event) => setNewLabel(event.target.value) })
          ),
          r("label", { className: "gsb-field" },
            r("span", { className: "gsb-field-label" }, "Relation to the new concept"),
            r("input", { className: "gsb-input", value: newRelation, maxLength: 80,
              onChange: (event) => setNewRelation(event.target.value) })
          )
        )
      )
    ),
    selectedNode && ["connect", "child"].includes(editorMode) && r("div", { className: "gsb-editor-footer" },
      editorMode === "connect" ? r("button", {
        type: "button", className: "gsb-btn gsb-btn-primary",
        disabled: saving || !linkTargets.length || !newRelation.trim(), onClick: addLink,
      }, linkTargets.length ? `Connect ${linkTargets.length} concept${linkTargets.length === 1 ? "" : "s"}` : "Select destinations")
      : r("button", { type: "button", className: "gsb-btn gsb-btn-primary", disabled: saving || !newLabel.trim(), onClick: addChild }, "Add concept")
    )
  );

  const head = r("div", { className: embedded ? "gsb-map-head" : "gsb-modal-head gsb-map-head" },
    r("div", null,
      r("strong", null, "Interactive map"),
      r("span", { className: "gsb-hint" },
        title || "Schema",
        ` · ${model.nodes.length} nodes · ${model.edges.length} relations`
      )
    ),
    r("div", { className: "gsb-actions" },
      onOpenPage && pageId && r("button", {
        type: "button",
        className: "gsb-btn gsb-btn-sm",
        onClick: openPage,
      }, "Open page"),
      !embedded && r("button", {
        type: "button",
        className: "gsb-btn gsb-btn-sm gsb-btn-ghost",
        onClick: requestClose,
      }, "Close")
    )
  );

  const toolbar = r("div", { className: "gsb-map-toolbar" },
    r("div", { className: "gsb-map-view-controls", role: "group", "aria-label": "Map view" },
      r("div", { className: "gsb-map-zoom-controls" },
        r("button", { type: "button", className: "gsb-btn gsb-btn-sm", "aria-label": "Zoom out", onClick: () => zoomBy(0.82) }, "−"),
        r("span", { className: "gsb-map-zoom-value" }, `${Math.round(scale * 100)}%`),
        r("button", { type: "button", className: "gsb-btn gsb-btn-sm", "aria-label": "Zoom in", onClick: () => zoomBy(1.22) }, "+")
      ),
      r("button", { type: "button", className: "gsb-btn gsb-btn-sm", onClick: fitView }, "Fit"),
      r("details", { className: "gsb-map-view-menu", onKeyDown: (event) => {
        if (event.key === "Escape") { event.currentTarget.open = false; event.stopPropagation(); }
      } },
        r("summary", { className: "gsb-btn gsb-btn-sm" }, "View"),
        r("div", { className: "gsb-map-view-options" },
          r("button", { type: "button", className: "gsb-btn gsb-btn-sm", onClick: collapseAll }, "Collapse all"),
          r("button", { type: "button", className: "gsb-btn gsb-btn-sm", onClick: expandAll }, "Expand all"),
          r("button", { type: "button", className: "gsb-btn gsb-btn-sm" + (showRelations ? " gsb-btn-primary" : ""),
            "aria-pressed": showRelations, onClick: () => setShowRelations((value) => !value),
          }, "Labels"),
          editing && r("button", { type: "button", className: "gsb-btn gsb-btn-sm", disabled: saving || !Object.keys(manualPositions).length,
            onClick: autoArrange }, "Auto arrange"),
          dirty && r("button", { type: "button", className: "gsb-btn gsb-btn-sm", disabled: saving, onClick: discardChanges }, "Discard all changes"),
          model.groups.length > 0 && r("div", { className: "gsb-map-legend" },
            model.groups.map((group) => r("span", { className: "gsb-map-legend-item", key: group.id },
              r("span", { className: "gsb-map-dot", style: { background: group.color } }), group.label))
          )
        )
      )
    ),
    r("div", { className: "gsb-map-edit-controls", role: "group", "aria-label": "Map changes" },
      r("button", { type: "button", className: "gsb-btn gsb-btn-sm" + (editing ? " gsb-btn-active" : ""),
        disabled: !canEdit || saving, "aria-pressed": editing,
        onClick: () => { setEditing((value) => !value); setMapError(""); setMapNotice(""); },
      }, editing ? "Hide editor" : "Edit"),
      (editing || dirty) && r("button", { type: "button", className: "gsb-btn gsb-btn-sm", disabled: saving || !history.length, onClick: undoEdit }, "Undo"),
      (editing || dirty) && r("button", {
        type: "button", className: "gsb-btn gsb-btn-sm gsb-btn-primary",
        disabled: saving || !dirty, onClick: saveChanges,
      }, saving ? "Saving…" : "Save changes"),
      dirty && r("span", { className: "gsb-map-dirty", role: "status", title: "Changes are not saved yet" }, "Unsaved")
    )
  );

  const status = (mapError || mapNotice) && r("div", {
    className: "gsb-map-status" + (mapError ? " is-error" : ""),
    role: mapError ? "alert" : "status",
  }, mapError || mapNotice);

  const card = r("div", {
    className: embedded ? "gsb-map-docked-card" : "gsb-modal-card gsb-map-dialog",
    role: embedded ? undefined : "dialog",
    "aria-modal": embedded ? undefined : "true",
    "aria-label": `Interactive map: ${title || "schema"}`,
  },
    head,
    toolbar,
    status,
    r("div", { className: "gsb-map-body" + (editing ? " has-editor" : "") },
      viewport,
      editorPanel
    )
  );

  if (embedded) return r("div", { className: "gsb-map-docked" }, card);

  return r("div", {
    className: "gsb-modal",
    role: "presentation",
    onMouseDown: (event) => {
      if (event.target === event.currentTarget) requestClose();
    },
  }, card);
}

function mapAnnotation(entry, fallbackTitle = "") {
  return {
    id: entry.block_id || entry.id,
    title: entry.file || fallbackTitle || entry.page_id || "",
    pageId: entry.page_id || "",
    page: Number.isFinite(entry.where?.page) ? entry.where.page : null,
    quote: entry.where?.quote || "",
    note: entry.where?.note || (entry.comments || []).map((c) => c.body).filter(Boolean).join("\n"),
    kind: entry.kind || entry.type || "",
  };
}

const SCOPES = [
  { value: "page", label: "Page", hint: "One chosen page" },
  { value: "range", label: "Range", hint: "From page A to page B" },
  { value: "chapter", label: "Chapter", hint: "Two markers in the text" },
  { value: "folder", label: "Folder", hint: "Folder and subfolders" },
  { value: "label", label: "Label", hint: "All pages with the label" },
  { value: "highlights", label: "Scattered highlights", hint: "Individual highlights or notes" },
];

const PDF_SCOPES = [
  { value: "whole", label: "Whole PDF", hint: "PDF text, highlights, notes, and figures" },
  { value: "range", label: "Page range", hint: "From physical page N to M, including the text" },
  { value: "highlights", label: "PDF highlights", hint: "Choose highlights or notes, with page text" },
];


const STEPS = [
  { id: "select", number: 1, label: "Selection", hint: "What to include" },
  { id: "settings", number: 2, label: "Settings", hint: "Detail and language" },
  { id: "result", number: 3, label: "Schema", hint: "Diagram and save" },
];


function SchemaMapView({ React, gamma, visible = true, navigation, close, viewId }) {
  const r = React.createElement;
  const targetPageId = String(navigation?.target?.pageId || "");
  const [schemas, setSchemas] = React.useState([]);
  const [library, setLibrary] = React.useState(null);
  const [selectedPageId, setSelectedPageId] = React.useState("");
  const [currentPageId, setCurrentPageId] = React.useState(() => (
    targetPageId || String(gamma?.workspace?.pageId || lastPdfPageId || "")
  ));
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [reloadTick, setReloadTick] = React.useState(0);
  const mapDirtyRef = React.useRef(false);
  const onMapDirtyChange = React.useCallback((dirty) => { mapDirtyRef.current = dirty; }, []);
  const canLeaveMap = () => !mapDirtyRef.current || window.confirm("There are unsaved changes. Leave this map anyway?");

  React.useEffect(() => {
    const updateCurrentPage = (id) => {
      setCurrentPageId(String(id || ""));
    };
    const cleanups = [];
    if (gamma?.events?.on) {
      cleanups.push(gamma.events.on("page.opened", ({ id }) => updateCurrentPage(id)));
      cleanups.push(gamma.events.on("page.closed", () => {
        window.setTimeout(() => updateCurrentPage(gamma?.workspace?.pageId || lastPdfPageId), 0);
      }));
    }
    return () => {
      for (const cleanup of cleanups) {
        try {
          if (typeof cleanup === "function") cleanup();
        } catch (_) {
          // The host may already have disposed this client.
        }
      }
    };
  }, [gamma]);

  React.useEffect(() => {
    if (!targetPageId) return;
    setCurrentPageId(targetPageId);
  }, [targetPageId]);

  React.useEffect(() => {
    setSelectedPageId("");
  }, [currentPageId]);

  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    (async () => {
      try {
        const tree = flattenTree(await getJson(gamma, "/api/blocks/root/children"));
        const rows = await loadSavedSchemas(gamma, tree);
        if (cancelled) return;
        setLibrary(tree);
        setSchemas(rows);
      } catch (e) {
        if (!cancelled) setError(e?.message || String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [gamma, reloadTick]);

  React.useEffect(() => {
    if (selectedPageId && !schemas.some((row) => row.pageId === selectedPageId)) {
      setSelectedPageId("");
    }
  }, [schemas, selectedPageId]);

  const matchedSchema = React.useMemo(() => {
    if (!schemas.length) return null;
    const direct = schemas.find((row) => row.pageId === currentPageId);
    if (direct) return direct;
    return schemas.find((row) => (
      (row.meta?.sourcePageIds || []).map(String).includes(currentPageId)
    )) || null;
  }, [schemas, currentPageId]);

  const activeSchema = schemas.find((row) => row.pageId === selectedPageId)
    || matchedSchema
    || null;
  const currentPage = React.useMemo(() => (
    (library?.pages || []).find((page) => String(page.id) === currentPageId) || null
  ), [library, currentPageId]);
  const currentPageTitle = currentPage ? titleOf(currentPage) : "";
  const currentPdf = currentPage && pageFormat(currentPage) === "PDF" ? currentPage : null;
  const currentPdfId = currentPdf ? String(currentPdf.id) : "";
  const currentPdfTitle = currentPdf ? titleOf(currentPdf) : "";
  const schemaGroups = React.useMemo(
    () => schemaPdfGroups(schemas, library?.pages || [], { currentPdfId }),
    [schemas, library, currentPdfId]
  );

  const openPage = (pageId) => {
    if (!canLeaveMap()) return;
    if (pageId && gamma?.workspace?.openPage) gamma.workspace.openPage(pageId);
    if (viewId === "map-dialog" && typeof close === "function") close();
  };
  const openGenerator = () => {
    if (!canLeaveMap()) return;
    if (gamma?.views?.open) gamma.views.open("builder");
    if (viewId === "map-dialog" && typeof close === "function") close();
  };

  const saveMap = async (graph, positions) => {
    if (!activeSchema) throw new Error("No schema selected.");
    const saved = await saveSchemaGraph(gamma, activeSchema.pageId, graph, positions);
    setSchemas((previous) => previous.map((row) => (
      row.pageId === activeSchema.pageId ? { ...row, meta: saved.meta } : row
    )));
    return saved;
  };

  const currentTitle = currentPdfTitle
    || currentPageTitle
    || (currentPageId ? "current page" : "");
  const heading = currentTitle || "Saved schemas";
  const context = !currentPageId
    ? "Open a PDF: the associated schema map will appear here."
    : matchedSchema
      ? `${currentPdf ? "PDF" : "Page"}: ${currentTitle}. Showing the associated schema.`
      : currentPdf
        ? `PDF: ${currentTitle}. No saved schema for this PDF: you can create one in the generator.`
        : `Page: ${currentTitle}. No saved schema is associated with this page; choose one from the list.`;
  const noCurrentSchema = !loading && !error && schemas.length > 0 && !activeSchema;

  return r("div", { className: "gsb-map-dock" },
    r("div", { className: "gsb-map-dockbar" },
      r("div", { className: "gsb-map-dock-context" },
        r("strong", null, heading),
        r("span", { className: "gsb-hint" }, context)
      ),
      r("div", { className: "gsb-actions" },
        schemas.length > 0 && r("label", { className: "gsb-map-dock-select" },
          r("span", { className: "sr-only" }, "Schema to show"),
          r("select", {
            className: "gsb-select",
            value: activeSchema?.pageId || "",
            "aria-label": "Schema to show",
            onChange: (event) => { if (canLeaveMap()) setSelectedPageId(event.target.value); },
          },
            !activeSchema && r("option", { value: "" }, "Choose a schema…"),
            schemaGroups.map((group) => r("optgroup", {
              key: group.key,
              label: `${group.title}${group.current ? " · open PDF" : ""}`,
            },
              group.rows.map((row) => r("option", { key: row.pageId, value: row.pageId },
                `${row.title || "Schema"} · ${row.meta?.stats?.nodes ?? "—"} nodes`
              ))
            ))
          )
        ),
        activeSchema && r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm",
          onClick: () => openPage(activeSchema.pageId),
        }, "Open schema"),
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm",
          disabled: loading,
          onClick: () => setReloadTick((value) => value + 1),
        }, loading ? "Refreshing…" : "Refresh"),
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm gsb-btn-ghost",
          onClick: openGenerator,
        }, "Generator")
      )
    ),
    error && r("div", { className: "gsb-map-status is-error", role: "alert" }, error),
    loading && !schemas.length && r("div", { className: "gsb-map-empty" }, "Loading saved schemas…"),
    !loading && !error && !schemas.length && r("div", { className: "gsb-map-empty" },
      r("strong", null, "No saved schema"),
      r("span", null, "Generate a schema from the PDF in the generator: it will appear here and in the «Schemi» folder."),
      r("button", {
        type: "button",
        className: "gsb-btn gsb-btn-primary",
        onClick: openGenerator,
      }, "Open generator")
    ),
    noCurrentSchema && r("div", { className: "gsb-map-empty" },
      r("strong", null, currentPdf ? "No schema for this PDF" : "No schema selected"),
      r("span", null, currentPdf
        ? "Generate a schema from this PDF: it will appear here and in the «Schemi» folder."
        : "Choose a schema from the list above or generate one in the generator."),
      r("button", {
        type: "button",
        className: "gsb-btn gsb-btn-primary",
        onClick: openGenerator,
      }, "Open generator")
    ),
    activeSchema && r("div", { className: "gsb-map-dock-view" },
      r(SchemaMindmap, {
        key: activeSchema.pageId,
        React,
        graph: activeSchema.meta.graph,
        title: activeSchema.title,
        pageId: activeSchema.pageId,
        schemaKey: activeSchema.pageId,
        positions: activeSchema.meta.layout?.positions || {},
        onOpenPage: openPage,
        onSaveGraph: saveMap,
        onDirtyChange: onMapDirtyChange,
        embedded: true,
      })
    )
  );
}

function Builder({ React, gamma, close, state, visible }) {
  const r = React.createElement;
  const [scope, setScope] = React.useState("page");
  const source = "pdf";
  const [pdfId, setPdfId] = React.useState("");
  const [pdfScope, setPdfScope] = React.useState("whole");
  const [pdfFrom, setPdfFrom] = React.useState("");
  const [pdfTo, setPdfTo] = React.useState("");
  const [pdfAnnotations, setPdfAnnotations] = React.useState([]);
  const [pdfAnnotationsLoading, setPdfAnnotationsLoading] = React.useState(false);
  const [pdfAnnotationsError, setPdfAnnotationsError] = React.useState("");
  const [openPageId, setOpenPageId] = React.useState(gamma?.workspace?.pageId || "");
  const [library, setLibrary] = React.useState({ folders: [], labels: [], pages: [], parentOf: new Map() });
  const [libraryLoading, setLibraryLoading] = React.useState(true);
  const [libraryError, setLibraryError] = React.useState("");
  const [reload, setReload] = React.useState(0);
  const [firstPage, setFirstPage] = React.useState(null);
  const [lastPage, setLastPage] = React.useState(null);
  const [folder, setFolder] = React.useState("");
  const [label, setLabel] = React.useState("");
  const [startMarker, setStartMarker] = React.useState("");
  const [endMarker, setEndMarker] = React.useState("");
  const [highlightIds, setHighlightIds] = React.useState(new Set());
  const [highlightList, setHighlightList] = React.useState([]);
  const [highlightLoading, setHighlightLoading] = React.useState(false);
  const [highlightError, setHighlightError] = React.useState("");
  const [highlightSearch, setHighlightSearch] = React.useState("");
  const [depth, setDepth] = React.useState(2);
  const [direction, setDirection] = React.useState("TB");
  const [language, setLanguage] = React.useState("italiano");
  const [extra, setExtra] = React.useState("");
  const [systemPrompt, setSystemPrompt] = React.useState(DEFAULT_SYSTEM_PROMPT);
  const [promptSaving, setPromptSaving] = React.useState(false);
  const [promptNotice, setPromptNotice] = React.useState("");
  const [promptError, setPromptError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [busyLabel, setBusyLabel] = React.useState("");
  const [error, setError] = React.useState("");
  const [result, setResult] = React.useState("");
  const [resultMeta, setResultMeta] = React.useState(null);
  const [resultPageId, setResultPageId] = React.useState("");
  const [resultView, setResultView] = React.useState("outline");
  const [stage, setStage] = React.useState("select");
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [mapSchema, setMapSchema] = React.useState(null);
  const [saveError, setSaveError] = React.useState("");
  const [saveNotice, setSaveNotice] = React.useState("");
  const [savedSchemas, setSavedSchemas] = React.useState([]);
  const [savedSchemasLoading, setSavedSchemasLoading] = React.useState(false);
  const [savedSchemasError, setSavedSchemasError] = React.useState("");
  const [savedSchemasReload, setSavedSchemasReload] = React.useState(0);
  const [copied, setCopied] = React.useState("");
  const [aiPermission, setAiPermission] = React.useState(null);
  const [requestingAi, setRequestingAi] = React.useState(false);
  const [models, setModels] = React.useState([]);
  const [modelCurrent, setModelCurrent] = React.useState("");
  const [modelLoading, setModelLoading] = React.useState(true);
  const [modelError, setModelError] = React.useState("");
  const [modelSaving, setModelSaving] = React.useState(false);
  const [modelNotice, setModelNotice] = React.useState("");
  const [modelReload, setModelReload] = React.useState(0);
  const resultRef = React.useRef(null);
  const rootRef = React.useRef(null);
  const lastRunRef = React.useRef(null);

  const pages = React.useMemo(() => library.pages.map((page) => {
    const properties = page.properties || {};
    const folderIds = Array.isArray(properties.folders) ? properties.folders : [];
    const names = folderIds
      .map((id) => library.folders.find((f) => f.id === id))
      .filter(Boolean)
      .map((f) => f.path);
    const title = titleOf(page);
    const folderPath = names[0] || "";
    return {
      id: page.id,
      title,
      type: pageFormat(page),
      folderIds,
      folderPath,
      labels: Array.isArray(properties.labels) ? properties.labels : [],
      optionLabel: title + (folderPath ? ` — ${folderPath}` : ""),
    };
  }), [library]);

  const schemaFolderIdSet = React.useMemo(() => schemaFolderIds(library), [library]);
  const schemaPageIdSet = React.useMemo(() => new Set(
    pages
      .filter((page) => page.folderIds.some((id) => schemaFolderIdSet.has(id)))
      .map((page) => page.id)
  ), [pages, schemaFolderIdSet]);
  const selectablePages = React.useMemo(
    () => pages.filter((page) => !schemaPageIdSet.has(page.id)),
    [pages, schemaPageIdSet]
  );

  const folderCounts = React.useMemo(() => {
    const counts = new Map();
    for (const f of library.folders) {
      const ids = subtreeIds(f.id, library.parentOf);
      counts.set(f.id, selectablePages.filter((p) => p.folderIds.some((id) => ids.has(id))).length);
    }
    return counts;
  }, [library, selectablePages]);

  React.useEffect(() => {
    const stop = gamma?.events?.on?.("page.opened", ({ id }) => {
      if (id) setOpenPageId(id);
    });
    return () => {
      if (typeof stop === "function") stop();
    };
  }, [gamma]);

  React.useEffect(() => {
    if (visible === false) return undefined;
    let live = true;
    setLibraryLoading(true);
    setLibraryError("");
    (async () => {
      try {
        const root = await getJson(gamma, "/api/blocks/root/children");
        if (!live) return;
        const tree = flattenTree(root);
        setLibrary(tree);
        const treeSchemaIds = schemaFolderIds(tree);
        const firstStudyPage = tree.pages.find((page) => !(page.properties?.folders || []).some((id) => treeSchemaIds.has(id))) || tree.pages[0];
        setOpenPageId((current) => current || gamma?.workspace?.pageId || firstStudyPage?.id || "");
      } catch (e) {
        if (live) setLibraryError(e.message || String(e));
      } finally {
        if (live) setLibraryLoading(false);
      }
    })();
    return () => { live = false; };
  }, [gamma, reload, visible]);

  React.useEffect(() => {
    if (visible === false || libraryLoading) return undefined;
    let live = true;
    setSavedSchemasLoading(true);
    setSavedSchemasError("");
    (async () => {
      try {
        const rows = await loadSavedSchemas(gamma, library);
        if (live) setSavedSchemas(rows);
      } catch (e) {
        if (live) setSavedSchemasError(e.message || String(e));
      } finally {
        if (live) setSavedSchemasLoading(false);
      }
    })();
    return () => { live = false; };
  }, [gamma, visible, library, libraryLoading, savedSchemasReload]);

  React.useEffect(() => {
    if (state?.permissions) {
      setAiPermission(Boolean(state.permissions.ai));
      return undefined;
    }
    let live = true;
    (async () => {
      try {
        const snapshot = await gamma?.getState?.();
        if (live && snapshot?.permissions) setAiPermission(Boolean(snapshot.permissions.ai));
      } catch (_) {
        // Older app: permission will be checked when the action is called.
      }
    })();
    return () => { live = false; };
  }, [gamma, state]);

  const savedSystemPrompt = String(state?.settings?.system_prompt || "");
  React.useEffect(() => {
    setSystemPrompt(savedSystemPrompt || DEFAULT_SYSTEM_PROMPT);
  }, [savedSystemPrompt]);

  React.useEffect(() => {
    if (visible === false) return undefined;
    const id = extensionIdFor(gamma, rootRef.current);
    if (!id) {
      setModelError("I can't identify the extension: reload the view.");
      setModelLoading(false);
      return undefined;
    }
    let live = true;
    setModelLoading(true);
    setModelError("");
    (async () => {
      try {
        const [modelsDoc, catalog] = await Promise.all([
          getJson(gamma, "/api/ai/models"),
          getJson(gamma, "/api/extensions"),
        ]);
        if (!live) return;
        const item = (catalog.extensions || []).find((entry) => entry.id === id);
        if (!item) throw new Error("Extension not found in Gamma settings.");
        setModels(Array.isArray(modelsDoc.models) ? modelsDoc.models : []);
        setModelCurrent(typeof item.aiModel === "string" ? item.aiModel : "");
      } catch (e) {
        if (live) setModelError(e.message || String(e));
      } finally {
        if (live) setModelLoading(false);
      }
    })();
    return () => { live = false; };
  }, [gamma, visible, modelReload, state?.revision]);

  React.useEffect(() => {
    if (source !== "pdf" || !pdfId || visible === false) {
      setPdfAnnotations([]);
      setPdfAnnotationsError("");
      setPdfAnnotationsLoading(false);
      return undefined;
    }
    let live = true;
    setPdfAnnotations([]);
    setPdfAnnotationsError("");
    setPdfAnnotationsLoading(true);
    (async () => {
      try {
        const doc = await pageNotes(gamma, pdfId);
        if (!live) return;
        const fallback = pages.find((p) => p.id === pdfId)?.title || "";
        setPdfAnnotations((doc.entries || []).map((entry) => mapAnnotation(entry, fallback)));
      } catch (e) {
        if (live) setPdfAnnotationsError(e.message || String(e));
      } finally {
        if (live) setPdfAnnotationsLoading(false);
      }
    })();
    return () => { live = false; };
  }, [source, pdfId, gamma, visible, pages]);

  React.useEffect(() => {
    if (source !== "library" || scope !== "highlights" || visible === false) return undefined;
    let live = true;
    setHighlightLoading(true);
    setHighlightError("");
    (async () => {
      try {
        const doc = await getJson(gamma, "/api/annotations?scope=home&state=all&format=json");
        if (!live) return;
        setHighlightList((doc.entries || []).map((entry) => mapAnnotation(entry)));
      } catch (e) {
        if (live) setHighlightError(e.message || String(e));
      } finally {
        if (live) setHighlightLoading(false);
      }
    })();
    return () => { live = false; };
  }, [source, scope, gamma, visible]);

  React.useEffect(() => {
    if (stage === "result" && result && resultRef.current?.scrollIntoView) {
      resultRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [result, stage]);

  React.useEffect(() => {
    if (!previewOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") setPreviewOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen]);

  React.useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(""), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  React.useEffect(() => {
    if (!modelNotice) return undefined;
    const timer = window.setTimeout(() => setModelNotice(""), 3200);
    return () => window.clearTimeout(timer);
  }, [modelNotice]);

  const allPages = selectablePages;
  const pdfPages = allPages.filter((p) => p.type === "PDF");
  const selectedPdf = pdfPages.find((p) => p.id === pdfId) || null;
  const savedSchemaGroups = React.useMemo(
    () => schemaPdfGroups(savedSchemas, library.pages, { currentPdfId: selectedPdf ? String(selectedPdf.id) : "" }),
    [savedSchemas, library, selectedPdf]
  );
  const pdfFromNumber = Number(pdfFrom);
  const pdfToNumber = Number(pdfTo);
  const pdfRangeValid = Number.isInteger(pdfFromNumber)
    && Number.isInteger(pdfToNumber)
    && pdfFromNumber >= 1
    && pdfToNumber >= pdfFromNumber;
  const pdfAnnotationPages = new Set(pdfAnnotations.map((a) => a.page).filter((n) => Number.isInteger(n))).size;
  const pdfRangeAnnotations = pdfRangeValid
    ? pdfAnnotations.filter((a) => Number.isInteger(a.page) && a.page >= pdfFromNumber && a.page <= pdfToNumber).length
    : 0;
  const pdfAnnotationInfo = pdfAnnotationsLoading
    ? "Loading PDF annotations…"
    : pdfAnnotationsError
      ? ""
      : pdfAnnotations.length
        ? `${pdfAnnotations.length} annotations in ${pdfAnnotationPages} ${pdfAnnotationPages === 1 ? "page" : "pages"}.`
        : "No annotations found.";
  const modelGroups = groupModelsByProvider(models);
  const currentModelMissing = Boolean(modelCurrent) && !models.some((model) => model.id === modelCurrent);
  const currentPage = pages.find((p) => p.id === openPageId) || null;
  const currentPageValue = currentPage || (openPageId ? {
    id: openPageId,
    title: "Current page",
    optionLabel: "Current page",
    folderPath: "",
    type: "Page",
  } : null);
  const selectedFolder = library.folders.find((f) => f.id === folder) || null;
  const pdfCount = pdfPages.length;

  let selectionCount = null;
  let selectionHint = "";
  let selectionName = "";
  if (source === "pdf") {
    if (!selectedPdf) {
      selectionCount = 0;
      selectionHint = "Choose a PDF first.";
    } else if (pdfScope === "whole") {
      selectionCount = null;
      selectionName = selectedPdf.title;
      selectionHint = "Whole PDF: extractable text is read, and highlights, notes, and figures are also used.";
    } else if (pdfScope === "range") {
      if (!pdfRangeValid) {
        selectionCount = 0;
        selectionHint = "Enter two valid physical pages (e.g. 86–90).";
      } else {
        selectionCount = pdfToNumber - pdfFromNumber + 1;
        selectionName = `${selectedPdf.title} · pp. ${pdfFromNumber}–${pdfToNumber}`;
        selectionHint = `${selectionCount} ${selectionCount === 1 ? "physical page" : "physical pages"} selected: the PDF text is read on the specified pages.`;
      }
    } else if (pdfScope === "highlights") {
      selectionCount = highlightIds.size;
      selectionName = selectedPdf.title;
      selectionHint = selectionCount
        ? "Quotes, notes, and the text of the selected pages will be used."
        : "Select at least one highlight or note from the PDF.";
    }
  } else if (scope === "page") {
    if (!openPageId) {
      selectionCount = 0;
      selectionHint = "Choose a page.";
    } else if (schemaPageIdSet.has(openPageId)) {
      selectionCount = 0;
      selectionHint = "This is a schema page: choose a study page to generate a new one.";
    } else {
      selectionCount = 1;
      selectionName = currentPage?.title || "Current page";
      selectionHint = currentPage
        ? `${currentPage.type}${currentPage.folderPath ? ` · ${currentPage.folderPath}` : " · no folder"}`
        : "The page is not in the library outline.";
    }
  } else if (scope === "range") {
    const i = allPages.findIndex((p) => p.id === firstPage?.id);
    const j = allPages.findIndex((p) => p.id === lastPage?.id);
    if (!firstPage || !lastPage || i < 0 || j < 0) {
      selectionCount = 0;
      selectionHint = "Choose the first and last page.";
    } else {
      const low = Math.min(i, j);
      const high = Math.max(i, j);
      selectionName = firstPage.title === lastPage.title ? firstPage.title : `${firstPage.title} → ${lastPage.title}`;
      if (low !== high && allPages[low].type === "PDF" && allPages[high].type === "PDF") {
        selectionCount = 0;
        selectionHint = "A range cannot start and end in two different PDFs. Use «From PDF» and specify the PDF's physical pages.";
      } else {
        selectionCount = high - low + 1;
        selectionHint = `${selectionCount} pages in library order.`;
      }
    }
  } else if (scope === "chapter") {
    if (!startMarker.trim() || !endMarker.trim()) {
      selectionCount = 0;
      selectionHint = "Enter both chapter markers.";
    } else {
      selectionCount = null;
      selectionHint = `Markers are searched across all ${allPages.length} pages of the library.`;
    }
  } else if (scope === "folder") {
    if (!selectedFolder) {
      selectionCount = 0;
      selectionHint = "Choose a folder.";
    } else {
      selectionCount = folderCounts.get(selectedFolder.id) || 0;
      selectionName = selectedFolder.path;
      selectionHint = selectionCount
        ? "Automatically includes all subfolders."
        : "The folder contains no pages.";
    }
  } else if (scope === "label") {
    const selectedLabel = library.labels.find((l) => l.id === label) || null;
    if (!selectedLabel) {
      selectionCount = 0;
      selectionHint = "Choose a label.";
    } else {
      selectionCount = allPages.filter((p) => p.labels.includes(selectedLabel.id)).length;
      selectionName = selectedLabel.name;
      selectionHint = "Includes all pages with this label.";
    }
  } else if (scope === "highlights") {
    selectionCount = highlightIds.size;
    selectionName = selectionCount === 1 ? "1 highlight" : `${selectionCount} highlight/note`;
    selectionHint = selectionCount ? "Selected quotes and notes will be used." : "Select at least one highlight or note.";
  }

  const selectionLabel = source === "pdf"
    ? (selectedPdf ? (PDF_SCOPES.find((s) => s.value === pdfScope)?.label || "From PDF") : "From PDF")
    : (SCOPES.find((s) => s.value === scope)?.label || "");
  const chapterMarkersMissing = source === "library" && scope === "chapter" && (!startMarker.trim() || !endMarker.trim());
  const activeHighlightList = source === "pdf" ? pdfAnnotations : highlightList;
  const activeHighlightLoading = source === "pdf" ? pdfAnnotationsLoading : highlightLoading;
  const activeHighlightError = source === "pdf" ? pdfAnnotationsError : highlightError;

  const visibleHighlights = activeHighlightList.filter((item) => {
    if (source === "pdf" && item.pageId && item.pageId !== pdfId) return false;
    const needle = normalize(highlightSearch);
    if (!needle) return true;
    return normalize(`${item.title} ${item.quote} ${item.note} ${item.kind}`).includes(needle);
  });
  const allVisibleHighlightsSelected = visibleHighlights.length > 0 && visibleHighlights.every((item) => highlightIds.has(item.id));

  const toggleHighlight = (id, checked) => {
    setHighlightIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleVisibleHighlights = (checked) => {
    setHighlightIds((prev) => {
      const next = new Set(prev);
      for (const item of visibleHighlights) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  };

  const choosePdf = (nextId) => {
    setPdfId(nextId);
    setPdfScope("whole");
    setPdfFrom("");
    setPdfTo("");
    setHighlightIds(new Set());
    setHighlightSearch("");
  };

  const pdfIdsKey = pdfPages.map((page) => page.id).join("|");
  React.useEffect(() => {
    if (!pdfPages.length) return;
    if (!pdfId || !pdfPages.some((page) => page.id === pdfId)) {
      choosePdf(pdfPages.find((page) => page.id === openPageId)?.id || pdfPages[0].id);
    }
  }, [pdfIdsKey, pdfId, openPageId]);

  const askAi = async () => {
    if (!gamma?.permissions?.request) return;
    setRequestingAi(true);
    setError("");
    try {
      const allowed = await gamma.permissions.request("ai");
      setAiPermission(Boolean(allowed));
      if (!allowed) setError("AI permission not granted: you can try again from Options → Extension permissions.");
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRequestingAi(false);
    }
  };

  const generate = async (options = {}) => {
    if (aiPermission === false) {
      setError("Generating a schema requires AI permission: use the «Authorize AI» button above.");
      return;
    }
    const useDepth = options.depth ?? depth;
    const useDirection = options.direction ?? direction;
    const useLanguage = options.language ?? language;
    const useExtra = options.extra ?? extra;
    const updatePageId = options.updatePageId || "";
    const previousRun = lastRunRef.current;
    setBusy(true);
    setBusyLabel("Preparing selection…");
    setError("");
    setSaveError("");
    setSaveNotice("");
    try {
      const selection = options.selection || (source === "pdf"
        ? await loadPdfSelection(gamma, { pdfId, pdfScope, pdfFrom, pdfTo, highlightIds })
        : await loadSelection(gamma, scope, {
          openPageId,
          first: firstPage,
          last: lastPage,
          folder,
          label,
          startMarker,
          endMarker,
          highlightIds,
        }));
      setBusyLabel(selection.pages.length
        ? `Generating schema from ${selection.pages.length} ${selection.pages.length === 1 ? "page" : "pages"}…`
        : "Generating schema from PDF text…");
      const response = await gamma.backend.call("flowchart", {
        scope: selection.actionScope || (options.selection ? "page" : scope),
        selection_label: selection.selectionLabel,
        pages: selection.pages,
        highlights: selection.highlights,
        figures: selection.figures,
        pdf_sources: selection.pdfSources || [],
        depth: useDepth,
        direction: useDirection,
        language: useLanguage,
        extra: useExtra,
      });
      if (!response?.mermaid) throw new Error("The generator did not return a schema.");
      const previousIds = updatePageId && previousRun?.pageId === updatePageId
        ? { introBlockId: previousRun.introBlockId, blockId: previousRun.blockId }
        : {};
      lastRunRef.current = {
        selection,
        response,
        depth: useDepth,
        direction: useDirection,
        language: useLanguage,
        extra: useExtra,
        pageId: updatePageId,
        ...previousIds,
      };
      setResult(response.mermaid);
      setResultPageId(updatePageId);
      setStage("result");
      setResultMeta({
        pages: selection.pages.length,
        extractionHighlights: selection.highlights.length,
        extractionFigures: selection.figures.length,
        blocks_used: response.blocks_used,
        highlights_used: response.highlights_used,
        figures_used: response.figures_used,
        pdf_text_chars: response.pdf_text_chars || 0,
        title: response.title || "",
        graph: response.graph,
        stats: response.stats,
        warnings: Array.isArray(response.warnings) ? response.warnings : [],
        depth: useDepth,
        direction: useDirection,
        language: useLanguage,
      });
      setBusyLabel("Saving schema…");
      try {
        const saved = await saveSchemaPage(gamma, response, selection, {
          depth: useDepth,
          language: useLanguage,
          direction: useDirection,
          update: updatePageId ? { pageId: updatePageId, ...previousIds } : undefined,
        });
        lastRunRef.current.pageId = saved.pageId;
        lastRunRef.current.introBlockId = saved.introBlockId;
        lastRunRef.current.blockId = saved.blockId;
        setResultPageId(saved.pageId);
        setResultMeta((prev) => (prev ? { ...prev, pageId: saved.pageId, title: saved.title || prev.title, layout: saved.meta?.layout || null } : prev));
        setSaveNotice("Schema saved in «Schemi».");
        setReload((n) => n + 1);
        setSavedSchemasReload((n) => n + 1);
      } catch (saveFailure) {
        setSaveError(saveFailure.message || String(saveFailure));
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
      setBusyLabel("");
    }
  };

  const saveModel = async (nextModel) => {
    if (modelSaving || busy || nextModel === modelCurrent) return;
    const id = extensionIdFor(gamma, rootRef.current);
    if (!id) {
      setModelError("I can't identify the extension: reload the view.");
      return;
    }
    const previous = modelCurrent;
    setModelSaving(true);
    setModelError("");
    setModelNotice("");
    setModelCurrent(nextModel);
    try {
      const snapshot = gamma?.getState ? await gamma.getState() : null;
      const revision = snapshot?.revision ?? state?.revision;
      if (revision == null) throw new Error("Reload the extension and try again.");
      await sendJson(gamma, `/api/extensions/${encodeURIComponent(id)}`, "PUT", {
        revision,
        // The view is open only while the extension is active. Do not send
        // back an old "enabled" value read from the catalog: it could disable it.
        enabled: true,
        aiModel: nextModel,
      });
      setModelNotice(nextModel ? "Model saved." : "Gamma's default model restored.");
      if (gamma?.getState) {
        try {
          await gamma.getState();
        } catch (_) {
          // The save already succeeded; the next load will refresh the revision.
        }
      }
    } catch (e) {
      setModelCurrent(previous);
      setModelError(e.message || String(e));
    } finally {
      setModelSaving(false);
    }
  };

  const saveSystemPrompt = async (value) => {
    if (promptSaving) return;
    setPromptSaving(true);
    setPromptNotice("");
    setPromptError("");
    try {
      if (!gamma?.configure || !gamma?.getState) {
        throw new Error("This Gamma version does not support extension settings.");
      }
      const before = await gamma.getState();
      const nextSettings = { ...(before?.settings || {}) };
      const prompt = String(value ?? systemPrompt).trim();
      const fallback = String(DEFAULT_SYSTEM_PROMPT || "").trim();
      if (!prompt || prompt === fallback) delete nextSettings.system_prompt;
      else nextSettings.system_prompt = prompt;
      await gamma.configure({ settings: nextSettings }, before);
      setSystemPrompt(prompt || DEFAULT_SYSTEM_PROMPT);
      setPromptNotice(prompt && prompt !== fallback
        ? "Custom system prompt saved."
        : "Default Italian system prompt restored.");
    } catch (e) {
      setPromptError(e?.message || String(e));
    } finally {
      setPromptSaving(false);
    }
  };

  const copy = async (text, key) => {
    try {
      await copyToClipboard(text);
      setCopied(key);
    } catch (e) {
      setError(e.message || String(e));
    }
  };

  const openSelectedPdfMap = () => {
    if (!pdfId) return;
    if (gamma?.views?.open) {
      gamma.views.open("map", { pageId: String(pdfId) });
      return;
    }
    setError("The map is available from the «PDF Schemas» button on the PDF page.");
  };

  const openSchemaPage = (pageId) => {
    if (!pageId) return;
    if (gamma?.workspace?.openPage) {
      gamma.workspace.openPage(pageId);
    } else {
      setError("Open the page from Gamma's library.");
    }
  };

  const openSchemaMap = (graph, title, pageId, schemaKey, layout = null) => {
    if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) {
      setError("This schema does not have enough data for the interactive map.");
      return;
    }
    setMapSchema({
      graph,
      title: title || "Schema",
      pageId: pageId || "",
      schemaKey: schemaKey || pageId || "",
      layout: layout || null,
    });
  };

  const saveMapEdits = async (graph, positions) => {
    const schema = mapSchema;
    if (!schema?.pageId) throw new Error("Save the schema to the library first.");
    const saved = await saveSchemaGraph(gamma, schema.pageId, graph, positions);
    const nextLayout = saved.meta?.layout || null;
    setMapSchema((previous) => (
      previous && previous.pageId === schema.pageId
        ? { ...previous, graph: saved.graph, layout: nextLayout }
        : previous
    ));
    setResultMeta((previous) => (
      previous && previous.pageId === schema.pageId
        ? { ...previous, graph: saved.graph, stats: saved.stats, layout: nextLayout }
        : previous
    ));
    setSavedSchemas((previous) => previous.map((row) => (
      row.pageId === schema.pageId ? { ...row, meta: saved.meta } : row
    )));
    if (resultPageId === schema.pageId) setResult(renderMermaidFromGraph(saved.graph));
    setSavedSchemasReload((value) => value + 1);
    return saved;
  };

  const schemaPageUrl = (pageId) => {
    if (!pageId || !gamma?.workspace?.id || typeof window === "undefined") return "";
    const params = new URLSearchParams({ block: pageId, ws: gamma.workspace.id });
    return `${window.location.pathname}?${params.toString()}`;
  };

  const goToStage = (nextStage) => {
    setStage(nextStage);
    if (rootRef.current?.scrollIntoView) {
      window.requestAnimationFrame(() => {
        rootRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  };

  const startNewSchema = () => {
    setError("");
    setSaveError("");
    setSaveNotice("");
    goToStage("select");
  };

  const retrySave = async () => {
    const run = lastRunRef.current;
    if (!run || busy) return;
    setBusy(true);
    setBusyLabel("Saving schema…");
    setSaveError("");
    try {
      const saved = await saveSchemaPage(gamma, run.response, run.selection, {
        depth: run.depth,
        language: run.language,
        direction: run.direction,
        update: run.pageId
          ? { pageId: run.pageId, introBlockId: run.introBlockId, blockId: run.blockId }
          : undefined,
      });
      run.pageId = saved.pageId;
      run.introBlockId = saved.introBlockId;
      run.blockId = saved.blockId;
      setResultPageId(saved.pageId);
      setResultMeta((prev) => (prev ? { ...prev, pageId: saved.pageId, layout: saved.meta?.layout || null } : prev));
      setSaveNotice("Schema saved in «Schemi».");
      setReload((n) => n + 1);
      setSavedSchemasReload((n) => n + 1);
    } catch (e) {
      setSaveError(e.message || String(e));
    } finally {
      setBusy(false);
      setBusyLabel("");
    }
  };

  const regenerateConciser = () => {
    const run = lastRunRef.current;
    if (!run || busy) return;
    const nextDepth = Math.max(1, Number(run.depth || depth) - 1);
    setDepth(nextDepth);
    generate({
      selection: run.selection,
      depth: nextDepth,
      direction: run.direction,
      language: run.language,
      extra: run.extra,
      updatePageId: run.pageId || resultPageId,
    });
  };

  const canRequestAi = Boolean(gamma?.permissions?.request);
  const selectionReady = !busy
    && !chapterMarkersMissing
    && !(selectionCount !== null && selectionCount === 0)
    && allPages.length > 0;
  const generateDisabled = busy
    || aiPermission === false
    || chapterMarkersMissing
    || (selectionCount !== null && selectionCount === 0);
  const selectionCtaHint = chapterMarkersMissing
    ? "Enter the opening and closing markers."
    : selectionCount === 0
      ? "Complete the selection to continue."
      : selectionHint || "Select the pages and press the button.";
  const generateHint = aiPermission === false
    ? "Authorize AI to use the generator."
    : chapterMarkersMissing
      ? "Enter the opening and closing markers."
      : selectionCount === 0
        ? "Complete the selection to continue."
        : "Generate and save the schema in the «Schemi» folder.";

  const resultDepth = resultMeta?.depth ?? depth;
  const resultGraph = resultMeta?.graph || null;
  const resultPageIdValue = resultPageId || resultMeta?.pageId || "";
  const resultPreviewUrl = resultPageIdValue ? schemaPageUrl(resultPageIdValue) : "";
  const resultStats = resultMeta?.stats || {
    nodes: resultGraph?.nodes?.length || 0,
    edges: resultGraph?.edges?.length || 0,
    groups: resultGraph?.groups?.length || 0,
  };
  const rResult = result && r("section", { className: "gsb-card gsb-result", ref: resultRef },
    r("div", { className: "gsb-card-head" },
      r("div", { className: "gsb-card-title" },
        r("span", { className: "gsb-step gsb-step-done" }, "✓"),
        r("div", null,
          r("h3", null, resultPageIdValue ? "Schema ready and saved" : "Schema ready"),
          r("p", null, resultPageIdValue
            ? "Find it in «My schemas» and in the library's «Schemi» folder: the diagram is in a collapsible block you can edit."
            : "The diagram is saved automatically in «Schemi»; if saving fails, you can try again below.")
        )
      ),
      r("div", { className: "gsb-actions" },
        resultPreviewUrl && r("button", {
          type: "button",
          className: "gsb-btn",
          onClick: () => setPreviewOpen(true),
        }, "Preview"),
        resultGraph?.nodes?.length > 0 && r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-primary",
          onClick: () => openSchemaMap(
            resultGraph,
            resultMeta?.title || "Schema",
            resultPageIdValue,
            resultPageIdValue,
            resultMeta?.layout || null
          ),
        }, "Interactive map"),
        resultPageIdValue && gamma?.workspace?.openPage && r("button", {
          type: "button",
          className: "gsb-btn",
          onClick: () => openSchemaPage(resultPageIdValue),
        }, "Open in library"),
        resultDepth > 1 && r("button", {
          type: "button",
          className: "gsb-btn",
          disabled: busy,
          onClick: regenerateConciser,
        }, "Regenerate more concise"),
        r("button", {
          type: "button",
          className: "gsb-btn",
          onClick: () => copy(result, "source"),
        }, copied === "source" ? "Copied!" : "Copy Mermaid"),
        r("button", {
          type: "button",
          className: "gsb-btn",
          onClick: () => copy("```mermaid\n" + result + "\n```", "block"),
        }, copied === "block" ? "Copied!" : "Copy as block")
      )
    ),
    saveError && r("div", { className: "gsb-alert gsb-alert-error", role: "alert" },
      r("strong", null, "Schema generated, but not saved"),
      r("span", null, saveError),
      r("button", { type: "button", className: "gsb-btn gsb-btn-sm", disabled: busy, onClick: retrySave }, "Retry save")
    ),
    saveNotice && r("div", { className: "gsb-alert gsb-alert-success", role: "status" }, saveNotice),
    resultMeta?.warnings?.length > 0 && r("div", { className: "gsb-alert gsb-alert-warn" },
      r("div", { className: "gsb-alert-copy" },
        r("strong", null, "Automatic checks"),
        r("span", null, resultMeta.warnings.join(" "))
      )
    ),
    r("div", { className: "gsb-chips" },
      r("span", { className: "gsb-chip" }, `Nodes: ${resultStats.nodes ?? "—"}`),
      r("span", { className: "gsb-chip" }, `Relations: ${resultStats.edges ?? "—"}`),
      r("span", { className: "gsb-chip" }, `Groups: ${resultStats.groups ?? "—"}`),
      resultMeta && r("span", { className: "gsb-chip" }, `Pages: ${resultMeta.pages ?? "—"}`),
      resultMeta && r("span", { className: "gsb-chip" }, `Blocks used: ${resultMeta.blocks_used ?? "—"}`),
      resultMeta && r("span", { className: "gsb-chip" }, `Highlights used: ${resultMeta.highlights_used ?? "—"}`),
      resultMeta && r("span", { className: "gsb-chip" }, `Figures used: ${resultMeta.figures_used ?? "—"}`),
      resultMeta && (source === "pdf" || resultMeta.pdf_text_chars > 0) && r("span", { className: "gsb-chip" }, `PDF text: ${resultMeta.pdf_text_chars ?? 0} characters`),
      r("span", { className: "gsb-chip" }, `Depth: ${resultDepth}`)
    ),
    r("div", { className: "gsb-tabs", role: "tablist", "aria-label": "Schema view" },
      r("button", {
        type: "button",
        role: "tab",
        "aria-selected": resultView === "outline",
        className: resultView === "outline" ? "gsb-tab gsb-tab-active" : "gsb-tab",
        onClick: () => setResultView("outline"),
      }, "Structure"),
      r("button", {
        type: "button",
        role: "tab",
        "aria-selected": resultView === "source",
        className: resultView === "source" ? "gsb-tab gsb-tab-active" : "gsb-tab",
        onClick: () => setResultView("source"),
      }, "Mermaid")
    ),
    resultView === "outline"
      ? r(SchemaOutline, { React, graph: resultGraph })
      : r("textarea", {
        className: "gsb-code",
        readOnly: true,
        value: result,
        rows: 18,
        "aria-label": "Generated Mermaid source",
        spellCheck: false,
      })
  );

  const rStepper = r("nav", { className: "gsb-steps", "aria-label": "Generator steps" },
    STEPS.map((item) => {
      const disabled = item.id === "result"
        ? !result
        : item.id === "settings"
          ? !selectionReady
          : false;
      const active = stage === item.id;
      const done = (item.id === "select" && stage !== "select")
        || (item.id === "settings" && stage === "result");
      return r("button", {
        key: item.id,
        type: "button",
        className: "gsb-step-tab" + (active ? " is-active" : "") + (done ? " is-done" : ""),
        disabled,
        "aria-current": active ? "step" : undefined,
        onClick: () => goToStage(item.id),
      },
        r("span", { className: "gsb-step-tab-number" }, done ? "✓" : item.number),
        r("span", { className: "gsb-step-tab-copy" },
          r("strong", null, item.label),
          r("span", null, item.hint)
        )
      );
    })
  );

  const rSelectionSummary = r("div", { className: "gsb-step-summary" },
    r("span", { className: "gsb-step-summary-label" }, "Selection"),
    r("div", { className: "gsb-step-summary-main" },
      r("strong", null, selectionName || selectionLabel || "No selection"),
      r("span", { className: "gsb-hint" },
        selectionCount === null
          ? `${selectionLabel} · all content`
          : `${selectionCount} ${selectionCount === 1 ? "item" : "items"} · ${selectionLabel}`
      )
    )
  );

  const modelDisabled = modelLoading || modelSaving || busy || aiPermission === false;
  const rModel = r("section", { className: "gsb-card gsb-model-card" },
    r("div", { className: "gsb-card-head" },
      r("div", { className: "gsb-card-title" },
        r("span", { className: "gsb-step" }, "AI"),
        r("div", null,
          r("h3", null, "AI model"),
          r("p", null, "Used only for this generator. Available models come from Gamma Settings → AI.")
        )
      ),
      r("div", { className: "gsb-actions" },
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm",
          disabled: modelLoading || modelSaving,
          onClick: () => setModelReload((n) => n + 1),
        }, modelLoading ? "Loading…" : "Reload models")
      )
    ),
    modelError && r("div", { className: "gsb-alert gsb-alert-error", role: "alert" },
      r("strong", null, "Unable to load or save the model"),
      r("span", null, modelError)
    ),
    !modelError && !modelLoading && !models.length && r("div", { className: "gsb-empty gsb-empty-sm" },
      r("strong", null, "No model configured in Gamma"),
      r("span", null, "Add an AI provider in Gamma Settings → AI, then press «Reload models».")
    ),
    (modelLoading || models.length > 0 || modelCurrent) && r("div", { className: "gsb-model-row" },
      r("div", { className: "gsb-field gsb-model-field" },
        r("label", { className: "gsb-field-label", htmlFor: "gsb-ai-model" }, "Model"),
        r("select", {
          id: "gsb-ai-model",
          className: "gsb-select",
          value: modelCurrent,
          disabled: modelDisabled,
          onChange: (e) => saveModel(e.target.value),
        },
          r("option", { value: "" }, "Gamma default (per task)"),
          currentModelMissing && r("option", { value: modelCurrent }, `${modelCurrent} (no longer available)`),
          modelGroups.map((group) => r("optgroup", { key: group.label, label: group.label },
            group.models.map((model) => r("option", { key: model.id, value: model.id }, model.model || model.id))
          ))
        ),
        r("span", { className: "gsb-hint", role: "status" },
          aiPermission === false
            ? "Authorize AI permission above to choose the model."
            : modelSaving
              ? "Saving model…"
              : modelNotice || (models.length
                  ? `${models.length} models available from Gamma. The default follows task-specific models.`
                  : "Loading model list…")
        )
      )
    )
  );

  const savedRow = (row) => {
    const stats = row.meta?.stats || {};
    const date = savedDate(row.updatedAt || row.meta?.createdAt);
    return r("div", { className: "gsb-saved-row", key: row.pageId },
      r("div", { className: "gsb-saved-main" },
        r("strong", null, row.title),
        r("span", { className: "gsb-saved-meta" },
          `${stats.nodes ?? "—"} nodes · ${stats.edges ?? "—"} relations${row.meta?.depth ? ` · depth ${row.meta.depth}` : ""}${date ? ` · ${date}` : ""}`
        )
      ),
      r("div", { className: "gsb-actions" },
        row.meta?.graph?.nodes?.length > 0 && r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm gsb-btn-primary",
          onClick: () => openSchemaMap(row.meta.graph, row.title, row.pageId, row.pageId, row.meta.layout || null),
        }, "Map"),
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm",
          onClick: () => openSchemaPage(row.pageId),
        }, "Open page")
      )
    );
  };

  const rSaved = r("section", { className: "gsb-card gsb-saved" },
    r("div", { className: "gsb-card-head" },
      r("div", { className: "gsb-card-title" },
        r("span", { className: "gsb-step" }, "S"),
        r("div", null,
          r("h3", null, "My schemas"),
          r("p", null, "Generated schemas are saved in the library's «Schemi» folder. The diagram is in a collapsible block.")
        )
      ),
      r("div", { className: "gsb-actions" },
        savedSchemas.length > 0 && r("span", { className: "gsb-chip" },
          `${savedSchemas.length} ${savedSchemas.length === 1 ? "schema" : "schemas"}`
        ),
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-sm",
          disabled: savedSchemasLoading,
          onClick: () => setSavedSchemasReload((n) => n + 1),
        }, savedSchemasLoading ? "Loading…" : "Refresh")
      )
    ),
    savedSchemasError && r("div", { className: "gsb-alert gsb-alert-error", role: "alert" },
      r("strong", null, "Unable to read saved schemas"),
      r("span", null, savedSchemasError)
    ),
    !savedSchemasError && savedSchemasLoading && !savedSchemas.length && r("div", { className: "gsb-loading gsb-loading-sm", role: "status" },
      r("span", { className: "gsb-spinner" }),
      "Loading schemas…"
    ),
    !savedSchemasError && !savedSchemasLoading && !savedSchemas.length && r("div", { className: "gsb-empty gsb-empty-sm" },
      r("strong", null, "No saved schema"),
      r("span", null, "Generate one: it will appear here and in the library's «Schemi» folder.")
    ),
    savedSchemas.length > 0 && r("div", { className: "gsb-saved-list" },
      savedSchemaGroups.map((group) => r("div", { className: "gsb-saved-group", key: group.key },
        r("div", { className: "gsb-saved-group-head" },
          r("strong", null, group.title),
          group.current && r("span", { className: "gsb-chip" }, "Selected PDF"),
          r("span", { className: "gsb-hint" },
            `${group.rows.length} ${group.rows.length === 1 ? "schema" : "schemas"}`
          )
        ),
        group.rows.map((row) => savedRow(row))
      ))
    )
  );

  return r("section", { className: "gsb-root", ref: rootRef },
    r("header", { className: "gsb-header" },
      r("div", null,
        r("div", { className: "gsb-eyebrow" }, "Gamma · Schema Generator"),
        r("h2", { className: "gsb-title" }, "Schema Generator"),
        r("p", { className: "gsb-subtitle" }, "Turn PDF text and notes into an editable concept map, saved in «Schemi».")
      ),
      r("div", { className: "gsb-actions" },
        selectedPdf && r("button", {
          type: "button",
          className: "gsb-btn",
          title: "Open the map of saved schemas for this PDF",
          onClick: openSelectedPdfMap,
        }, "PDF Schemas"),
        r("button", {
          type: "button",
          className: "gsb-btn",
          disabled: libraryLoading || busy,
          onClick: () => setReload((n) => n + 1),
        }, libraryLoading ? "Refreshing…" : "Refresh library"),
        close && r("button", { type: "button", className: "gsb-btn gsb-btn-ghost", onClick: close }, "Close")
      )
    ),

    rStepper,

    stage === "select" && r("div", { className: "gsb-summary" },
      r("div", { className: "gsb-metric" },
        r("span", { className: "gsb-metric-value" }, pdfCount),
        r("span", { className: "gsb-metric-label" }, pdfCount === 1 ? "PDF in library" : "PDFs in library"),
        r("span", { className: "gsb-metric-sub" }, pdfCount ? "Choose one for the selection" : "No PDF")
      ),
      r("div", { className: "gsb-metric gsb-metric-accent" },
        r("span", { className: "gsb-metric-value" }, selectionCount === null ? "—" : selectionCount),
        r("span", { className: "gsb-metric-label" }, "In the selection"),
        r("span", { className: "gsb-metric-sub" }, selectionName || selectionLabel)
      )
    ),

    libraryError && r("div", { className: "gsb-alert gsb-alert-error", role: "alert" },
      r("strong", null, "Unable to read the library"),
      r("span", null, libraryError),
      r("button", { type: "button", className: "gsb-btn gsb-btn-sm", onClick: () => setReload((n) => n + 1) }, "Try again")
    ),

    stage === "select" && r("details", { className: "gsb-saved-disclosure" },
      r("summary", null, `My schemas (${savedSchemas.length})`), rSaved),

    stage === "settings" && aiPermission === false && r("div", { className: "gsb-alert gsb-alert-warn" },
      r("div", { className: "gsb-alert-copy" },
        r("strong", null, "AI permission needed"),
        r("span", null, "The schema is generated by Gamma's AI model. Grant permission to the extension: no key is required.")
      ),
      canRequestAi
        ? r("button", { type: "button", className: "gsb-btn gsb-btn-primary", disabled: requestingAi, onClick: askAi },
          requestingAi ? "Requesting…" : "Authorize AI")
        : r("span", { className: "gsb-hint" }, "Open Options → Extension permissions to authorize AI.")
    ),

    stage === "settings" && rSelectionSummary,
    stage === "settings" && rModel,

    libraryLoading && !allPages.length && r("div", { className: "gsb-loading", role: "status" },
      r("span", { className: "gsb-spinner" }),
      "Loading library…"
    ),

    !libraryLoading && !pdfCount && !libraryError && r("div", { className: "gsb-empty" },
      r("strong", null, "No PDFs in library"),
      r("span", null, "Create or import a PDF in Gamma, then press «Refresh library».")
    ),

    pdfCount > 0 && (stage === "select" || stage === "settings") && r("div", { className: "gsb-grid gsb-grid-single" },
      stage === "select" && r("section", { className: "gsb-card gsb-card-selection" },
        r("div", { className: "gsb-card-head" },
          r("div", { className: "gsb-card-title" },
            r("span", { className: "gsb-step" }, "1"),
            r("div", null,
              r("h3", null, "Choose the PDF"),
              r("p", null, "Use the whole document, a page range, or selected highlights.")
            )
          ),
          r("span", { className: "gsb-pill" }, selectionLabel)
        ),

        source === "pdf" && r(React.Fragment, null,
          r("div", { className: "gsb-field" },
            r("label", { className: "gsb-field-label", htmlFor: "gsb-pdf-select" }, "PDF"),
            r("select", {
              id: "gsb-pdf-select",
              className: "gsb-select",
              value: selectedPdf?.id || "",
              disabled: !pdfPages.length,
              onChange: (e) => choosePdf(e.target.value),
            },
              r("option", { value: "" }, pdfPages.length ? "Choose a PDF…" : "No PDFs in library"),
              pdfPages.map((p) => r("option", { key: p.id, value: p.id },
                p.title + (p.folderPath ? ` — ${p.folderPath}` : "")
              ))
            ),
            r("span", { className: "gsb-hint" },
              selectedPdf
                ? "Page ranges use the PDF’s physical page numbers."
                : (selectionHint || "Choose a PDF first."))
          ),

          selectedPdf && r("div", { className: "gsb-field" },
            r("span", { className: "gsb-field-label" }, "What to use from the PDF"),
            r("div", { className: "gsb-scopes", role: "group", "aria-label": "PDF selection type" },
              PDF_SCOPES.map((item) => r("button", {
                key: item.value,
                type: "button",
                className: "gsb-scope" + (pdfScope === item.value ? " is-active" : ""),
                "aria-pressed": pdfScope === item.value,
                onClick: () => setPdfScope(item.value),
              },
                r("span", { className: "gsb-scope-title" }, item.label),
                r("span", { className: "gsb-scope-hint" }, item.hint)
              ))
            )
          ),

          selectedPdf && pdfScope === "range" && r("div", { className: "gsb-controls" },
            r("div", { className: "gsb-field" },
              r("label", { className: "gsb-field-label", htmlFor: "gsb-pdf-from" }, "From physical page"),
              r("input", {
                id: "gsb-pdf-from",
                type: "number",
                min: 1,
                step: 1,
                inputMode: "numeric",
                className: "gsb-input",
                value: pdfFrom,
                placeholder: "e.g. 86",
                onChange: (e) => setPdfFrom(e.target.value),
              })
            ),
            r("div", { className: "gsb-field" },
              r("label", { className: "gsb-field-label", htmlFor: "gsb-pdf-to" }, "To physical page"),
              r("input", {
                id: "gsb-pdf-to",
                type: "number",
                min: 1,
                step: 1,
                inputMode: "numeric",
                className: "gsb-input",
                value: pdfTo,
                placeholder: "e.g. 90",
                onChange: (e) => setPdfTo(e.target.value),
              })
            )
          ),

          selectedPdf && (pdfScope === "whole" || pdfScope === "range") && r("div", { className: "gsb-field gsb-field-wide" },
            selectionHint && r("span", { className: "gsb-hint" }, selectionHint),
            pdfAnnotationInfo && r("span", { className: "gsb-hint" },
              pdfScope === "range" && pdfRangeValid
                ? `${pdfRangeAnnotations} ${pdfRangeAnnotations === 1 ? "annotation" : "annotations"} in pages ${pdfFromNumber}–${pdfToNumber}.`
                : pdfAnnotationInfo
            )
          ),

          selectedPdf && pdfScope === "highlights" && r("div", { className: "gsb-field gsb-field-wide" },
            r("div", { className: "gsb-highlight-bar" },
              r("input", {
                type: "search",
                className: "gsb-input gsb-search",
                value: highlightSearch,
                placeholder: "Search PDF quotes and notes…",
                "aria-label": "Search PDF highlights",
                onChange: (e) => setHighlightSearch(e.target.value),
              }),
              r("button", {
                type: "button",
                className: "gsb-btn gsb-btn-sm",
                disabled: !visibleHighlights.length,
                onClick: () => toggleVisibleHighlights(!allVisibleHighlightsSelected),
              }, allVisibleHighlightsSelected ? "Deselect visible" : "Select visible")
            ),
            activeHighlightLoading && r("div", { className: "gsb-loading gsb-loading-sm" },
              r("span", { className: "gsb-spinner" }), "Loading PDF highlights…"
            ),
            activeHighlightError && r("div", { className: "gsb-alert gsb-alert-error" }, activeHighlightError),
            !activeHighlightLoading && !activeHighlightError && !activeHighlightList.length && r("div", { className: "gsb-empty gsb-empty-sm" },
              "No highlights or notes in this PDF."
            ),
            activeHighlightList.length > 0 && r("div", { className: "gsb-checklist", role: "group", "aria-label": "PDF highlights and notes" },
              !visibleHighlights.length && r("div", { className: "gsb-empty gsb-empty-sm" }, "No results for this search."),
              visibleHighlights.map((item) => r("label", { key: item.id, className: "gsb-check" },
                r("input", {
                  type: "checkbox",
                  checked: highlightIds.has(item.id),
                  onChange: (e) => toggleHighlight(item.id, e.target.checked),
                }),
                r("span", { className: "gsb-check-body" },
                  r("span", { className: "gsb-check-meta" },
                    `${item.title}${item.page ? ` · p. ${item.page}` : ""}${item.kind ? ` · ${item.kind}` : ""}`),
                  item.quote && r("span", { className: "gsb-check-quote" }, item.quote),
                  item.note && r("span", { className: "gsb-check-note" }, item.note),
                  !item.quote && !item.note && r("span", { className: "gsb-check-quote" }, "(no text)")
                )
              ))
            ),
            selectionCount > 0 && r("span", { className: "gsb-hint" }, `${selectionCount} ${selectionCount === 1 ? "item selected" : "items selected"}`)
          )
        ),
      ),

      stage === "settings" && r("section", { className: "gsb-card" },
        r("div", { className: "gsb-card-head" },
          r("div", { className: "gsb-card-title" },
            r("span", { className: "gsb-step" }, "2"),
            r("div", null,
              r("h3", null, "Schema settings"),
              r("p", null, "Define how detailed the schema should be and how its nodes should be labeled.")
            )
          )
        ),
        r("div", { className: "gsb-controls gsb-controls-2" },
          r("div", { className: "gsb-field" },
            r("label", { className: "gsb-field-label" }, "Depth"),
            r("select", { className: "gsb-select", value: depth, onChange: (e) => setDepth(Number(e.target.value)) },
              r("option", { value: 1 }, "1 — essential"),
              r("option", { value: 2 }, "2 — detailed"),
              r("option", { value: 3 }, "3 — comprehensive")
            ),
            r("span", { className: "gsb-hint" }, depth === 1 ? "Up to about 15 nodes." : depth === 2 ? "About 15–30 nodes." : "Up to about 40 nodes.")
          ),
          r("div", { className: "gsb-field" },
            r("label", { className: "gsb-field-label" }, "Direction"),
            r("select", { className: "gsb-select", value: direction, onChange: (e) => setDirection(e.target.value) },
              r("option", { value: "TB" }, "TB — top to bottom"),
              r("option", { value: "LR" }, "LR — left to right")
            )
          ),
          r("div", { className: "gsb-field" },
            r("label", { className: "gsb-field-label" }, "Label language"),
            r("select", { className: "gsb-select", value: language, onChange: (e) => setLanguage(e.target.value) },
              r("option", { value: "italiano" }, "Italian"),
              r("option", { value: "inglese" }, "English")
            )
          ),
          r("div", { className: "gsb-field gsb-field-wide" },
            r("label", { className: "gsb-field-label" }, "Extra instructions"),
            r("textarea", {
              className: "gsb-input gsb-textarea",
              value: extra,
              rows: 3,
              placeholder: "e.g. Highlight relationships between structures, use few subgroups…",
              onChange: (e) => setExtra(e.target.value),
            })
          )
        ),
        r("details", { className: "gsb-prompt-settings" },
          r("summary", null, "Advanced: custom AI prompt"),
          r("div", { className: "gsb-field" },
            r("label", { className: "gsb-field-label", htmlFor: "gsb-system-prompt" }, "System prompt"),
            r("textarea", {
              id: "gsb-system-prompt",
              className: "gsb-input gsb-textarea",
              value: systemPrompt,
              rows: 8,
              spellCheck: false,
              placeholder: "Leave empty to use the default Italian prompt.",
              onChange: (e) => {
                setSystemPrompt(e.target.value);
                setPromptNotice("");
                setPromptError("");
              },
            }),
            r("span", { className: "gsb-hint" },
              "Optional: replace the default generation instructions. Save the prompt before generating a schema."
            ),
            r("div", { className: "gsb-actions gsb-prompt-actions" },
              r("button", {
                type: "button",
                className: "gsb-btn gsb-btn-sm",
                disabled: promptSaving,
                onClick: () => saveSystemPrompt(systemPrompt),
              }, promptSaving ? "Saving…" : "Save prompt"),
              r("button", {
                type: "button",
                className: "gsb-btn gsb-btn-sm",
                disabled: promptSaving,
                onClick: () => {
                  setSystemPrompt(DEFAULT_SYSTEM_PROMPT);
                  saveSystemPrompt(DEFAULT_SYSTEM_PROMPT);
                },
              }, "Restore default"),
            ),
            promptNotice && r("span", { className: "gsb-hint gsb-prompt-ok", role: "status" }, promptNotice),
            promptError && r("span", { className: "gsb-hint gsb-prompt-error", role: "alert" }, promptError)
          )
        )
      )
    ),

    error && r("div", { className: "gsb-alert gsb-alert-error", role: "alert" },
      r("strong", null, "Something went wrong"),
      r("span", null, error)
    ),

    (allPages.length > 0 || stage === "result") && r("div", { className: "gsb-generate" },
      stage === "select" && r(React.Fragment, null,
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-primary gsb-btn-lg",
          disabled: !selectionReady,
          onClick: () => goToStage("settings"),
        }, "Next: settings"),
        r("div", { className: "gsb-generate-copy" },
          r("span", { className: "gsb-generate-title" }, "Ready to continue"),
          r("span", { className: "gsb-hint", role: "status" }, selectionCtaHint)
        )
      ),

      stage === "settings" && r(React.Fragment, null,
        r("button", {
          type: "button",
          className: "gsb-btn",
          disabled: busy,
          onClick: () => goToStage("select"),
        }, "Back"),
        r("button", {
          type: "button",
          className: "gsb-btn gsb-btn-primary gsb-btn-lg",
          disabled: generateDisabled,
          onClick: generate,
        }, busy ? (busyLabel || "Generating…") : "Generate and save schema"),
        r("div", { className: "gsb-generate-copy" },
          r("span", { className: "gsb-generate-title" }, busy ? (busyLabel || "Working…") : "Ready to generate"),
          r("span", { className: "gsb-hint", role: "status" }, generateHint)
        )
      ),

      stage === "result" && r(React.Fragment, null,
        r("button", {
          type: "button",
          className: "gsb-btn",
          disabled: busy,
          onClick: startNewSchema,
        }, "New schema"),
        r("div", { className: "gsb-generate-copy" },
          r("span", { className: "gsb-generate-title" }, saveError ? "Schema to save" : "Schema ready"),
          r("span", { className: "gsb-hint", role: "status" },
            saveError
              ? "Retry saving from the schema card."
              : "The schema is in «Schemi»; you can open it or generate another."
          )
        )
      )
    ),

    stage === "result" && rResult,

    previewOpen && resultPreviewUrl && r("div", {
      className: "gsb-modal",
      role: "presentation",
      onMouseDown: (event) => {
        if (event.target === event.currentTarget) setPreviewOpen(false);
      },
    },
      r("div", {
        className: "gsb-modal-card",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Schema preview",
      },
        r("div", { className: "gsb-modal-head" },
          r("div", null,
            r("strong", null, "Schema preview"),
            r("span", { className: "gsb-hint" }, "The diagram is rendered from the page saved in Gamma.")
          ),
          r("div", { className: "gsb-actions" },
            r("a", {
              className: "gsb-btn",
              href: resultPreviewUrl,
              target: "_blank",
              rel: "noopener",
            }, "Open in a tab"),
            r("button", {
              type: "button",
              className: "gsb-btn gsb-btn-ghost",
              onClick: () => setPreviewOpen(false),
            }, "Close")
          )
        ),
        r("iframe", {
          className: "gsb-preview-frame",
          src: resultPreviewUrl,
          title: "Schema preview in the library",
        })
      )
    ),

    mapSchema && r(SchemaMindmap, {
      React,
      graph: mapSchema.graph,
      title: mapSchema.title,
      pageId: mapSchema.pageId,
      schemaKey: mapSchema.schemaKey,
      positions: mapSchema.layout?.positions || {},
      onClose: () => setMapSchema(null),
      onOpenPage: (pageId) => {
        setMapSchema(null);
        openSchemaPage(pageId);
      },
      onSaveGraph: saveMapEdits,
    })
  );
}


export default function SchemaBuilderExtension(props) {
  const { React, viewId } = props;
  if (viewId === "map" || viewId === "map-dialog") return React.createElement(SchemaMapView, props);
  return React.createElement(Builder, props);
}


function injectPdfSchemasButtonStyle() {
  if (typeof document === "undefined" || document.getElementById("gsb-pdf-fab-style")) return;
  const style = document.createElement("style");
  style.id = "gsb-pdf-fab-style";
  style.textContent = `
    #gsb-pdf-fab-wrap {
      position: fixed;
      left: 14px;
      bottom: 94px;
      z-index: 60;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    #gsb-pdf-fab-wrap[hidden] { display: none !important; }
    #gsb-pdf-fab {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 9px 13px;
      border: 1px solid color-mix(in srgb, var(--accent, #4f46e5) 48%, transparent);
      border-radius: 999px;
      background: var(--accent-fill, var(--accent, #4f46e5));
      color: var(--on-accent, #fff);
      font: inherit;
      font-size: 13px;
      font-weight: 650;
      line-height: 1.2;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);
      transition: background 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease;
    }
    #gsb-pdf-fab-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: 1px solid var(--border, rgba(0, 0, 0, 0.16));
      border-radius: 999px;
      background: var(--bg-page, #fff);
      color: var(--fg, #111);
      font: inherit;
      font-size: 17px;
      font-weight: 500;
      line-height: 1;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
      opacity: 0.9;
    }
    body:has(.reportOverlay) #gsb-pdf-fab-wrap { visibility: hidden; pointer-events: none; }
    #gsb-pdf-fab::before {
      content: "";
      width: 14px;
      height: 14px;
      flex: none;
      background: currentColor;
      opacity: 0.9;
      clip-path: polygon(0 20%, 46% 20%, 46% 0, 100% 0, 100% 100%, 0 100%, 0 60%, 60% 60%, 60% 50%, 0 50%);
    }
    #gsb-pdf-fab:hover {
      background: var(--accent-hover, #4338ca);
      transform: translateY(-1px);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
    }
    #gsb-pdf-fab:active { transform: translateY(0); }
    #gsb-pdf-fab:focus-visible, #gsb-pdf-fab-close:focus-visible {
      outline: 2px solid var(--focus-ring, var(--accent, #4f46e5));
      outline-offset: 2px;
    }
    #gsb-pdf-fab-close:hover {
      background: var(--bg-hover, #f3f4f6);
      opacity: 1;
    }
    @media (max-width: 760px) {
      #gsb-pdf-fab-wrap { left: 10px; bottom: 88px; }
      #gsb-pdf-fab { padding: 8px 11px; font-size: 12px; }
    }
  `;
  document.head.appendChild(style);
}

export function activate(gamma) {
  if (typeof document === "undefined" || typeof window === "undefined") return undefined;
  injectPdfSchemasButtonStyle();
  const previous = document.getElementById("gsb-pdf-fab-wrap");
  if (previous) previous.remove();
  const wrap = document.createElement("div");
  wrap.id = "gsb-pdf-fab-wrap";
  wrap.hidden = true;
  const button = document.createElement("button");
  button.id = "gsb-pdf-fab";
  button.type = "button";
  button.className = "gsb-pdf-fab";
  button.hidden = true;
  button.textContent = "PDF Schemas";
  button.title = "Open the schema map for this PDF";
  button.setAttribute("aria-label", "Open the schema map for this PDF");
  button.setAttribute("aria-haspopup", "dialog");
  const closeButton = document.createElement("button");
  closeButton.id = "gsb-pdf-fab-close";
  closeButton.type = "button";
  closeButton.textContent = "×";
  closeButton.title = "Hide the PDF Schemas button";
  closeButton.setAttribute("aria-label", "Hide the PDF Schemas button");
  wrap.appendChild(button);
  wrap.appendChild(closeButton);
  document.body.appendChild(wrap);

  let alive = true;
  let requestId = 0;
  let currentPageId = "";
  const dismissedPages = new Set();
  const hide = () => { wrap.hidden = true; };
  const show = () => {
    if (dismissedPages.has(currentPageId)) {
      hide();
      return;
    }
    wrap.hidden = false;
  };
  const check = async (rawId) => {
    const pageId = String(rawId || "");
    const id = ++requestId;
    currentPageId = pageId;
    if (!pageId) {
      hide();
      return;
    }
    hide();
    try {
      const block = await getJson(gamma, `/api/blocks/${encodeURIComponent(pageId)}`);
      if (!alive || id !== requestId) return;
      if (pageFormat(block) === "PDF") {
        lastPdfPageId = pageId;
        show();
      }
    } catch (_) {
      if (id === requestId) hide();
    }
  };
  const cleanups = [];
  if (gamma?.events?.on) {
    cleanups.push(gamma.events.on("page.opened", ({ id }) => { check(id); }));
    cleanups.push(gamma.events.on("page.closed", () => {
      window.setTimeout(() => {
        if (alive) check(gamma?.workspace?.pageId);
      }, 0);
    }));
  }
  const onClick = () => {
    if (!currentPageId) return;
    if (gamma?.views?.open) gamma.views.open("map-dialog", { pageId: currentPageId });
    else if (gamma?.showMessage) gamma.showMessage("Open the map from the extension button.");
  };
  const onClose = () => {
    if (currentPageId) dismissedPages.add(currentPageId);
    hide();
  };
  button.addEventListener("click", onClick);
  closeButton.addEventListener("click", onClose);
  check(gamma?.workspace?.pageId);

  return () => {
    alive = false;
    requestId += 1;
    for (const cleanup of cleanups) {
      try {
        if (typeof cleanup === "function") cleanup();
      } catch (_) {
        // The host may already have disposed this client.
      }
    }
    button.removeEventListener("click", onClick);
    closeButton.removeEventListener("click", onClose);
    wrap.remove();
  };
}
