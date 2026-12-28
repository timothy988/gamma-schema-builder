"""Schema generator (Plugin A).

The browser collects the selection (current page, range, chapter, folder/label,
scattered highlights) and the extracted text + highlights/notes, and passes it
here. The server asks the model for a JSON graph, validates it, and converts it
to Mermaid. Saving to the library is done by the browser view.
"""
import json
import re

MAX_PROMPT_CHARS = 180_000
MAX_PDF_TEXT_CHARS = 100_000
MAX_SYSTEM_PROMPT_CHARS = 30_000
MAX_GROUPS = 6
NODE_BUDGETS = {1: 14, 2: 30, 3: 40}

SYSTEM = """Sei un esperto che costruisce schemi concettuali come grafi di concetti e relazioni.
Devi restituire SOLO un oggetto JSON valido, senza testo, commenti o code fence.

Formato:
{
  "title": "titolo breve dello schema",
  "groups": [{"id": "g1", "label": "nome gruppo"}],
  "nodes": [
    {"id": "n1", "label": "concetto", "group": "g1", "highlight": false}
  ],
  "edges": [
    {"from": "n1", "to": "n2", "label": "comprende"}
  ]
}

Regole:
- Un solo nodo per concetto. Non ripetere lo stesso concetto con id diversi: usa la stessa etichetta e un solo nodo, poi collegalo dove serve.
- ID nodo univoci (`n1`, `n2`...), etichette brevi (2-6 parole) in italiano salvo indicazione; gruppi facoltativi (max 6) con id `g1`, `g2`...
- Ogni relazione ha una label breve (1-4 parole) che dice cosa fa il collegamento: "comprende", "comunica con", "dà passaggio a", "si articola con", "delimita", "forma", "accoglie", "origina", "si inserisce in", "appartiene a". Non inventare relazioni: usa solo quelle affermate dal materiale. Se il testo dice una relazione più precisa di "comprende", usa quella.
- Usa `highlight: true` solo per i nodi che citano esplicitamente passaggi evidenziati o note dell'utente.
- Rispetta il budget di nodi indicato. Non aggiungere contenuti che non sono nel materiale; in dubbio usa nodi più generali o ometti.
- Niente HTML né caratteri che rompano Mermaid (`<`, `>`, `|`, virgolette doppie): usa apostrofi e parole.
- Se il materiale è lacunoso, crea uno schema parziale con ciò che c'è, senza chiedere chiarimenti.
- Restituisci solo l'oggetto JSON."""

SCOPE_LABELS = {
    "page": "una pagina",
    "range": "un intervallo di pagine",
    "chapter": "un capitolo",
    "folder": "una cartella",
    "label": "una label",
    "highlights": "highlight/note sparsi",
}
DEPTH = {
    1: "essenziale: solo i concetti principali.",
    2: "dettagliato: concetti principali e relazioni secondarie.",
    3: "esaustivo: includi anche sottoconcetti e dettagli rilevanti presenti nel testo.",
}


def _norm(value):
    return re.sub(r"\s+", " ", str(value or "")).strip().lower()


def _system_prompt(args, ctx=None):
    candidate = args.get("system_prompt") if isinstance(args, dict) else ""
    if not isinstance(candidate, str) or not candidate.strip():
        settings = getattr(ctx, "settings", None) or {}
        candidate = settings.get("system_prompt") if isinstance(settings, dict) else ""
    value = str(candidate or "").strip()
    if value:
        return value[:MAX_SYSTEM_PROMPT_CHARS]
    return SYSTEM


def _list(value):
    return value if isinstance(value, list) else []


def _selection(args):
    scope = str(args.get("scope") or "range").lower()
    if scope not in SCOPE_LABELS:
        raise ValueError("Unrecognized scope: use page, range, chapter, folder, label, or highlights.")
    pages = [p for p in _list(args.get("pages")) if isinstance(p, dict)]
    highlights = [h for h in _list(args.get("highlights")) if isinstance(h, dict)]
    figures = [f for f in _list(args.get("figures")) if isinstance(f, dict)]
    return scope, pages, highlights, figures


def _action_owner(ctx):
    account = getattr(getattr(ctx, "ai", None), "_account", None)
    return str(getattr(account, "owner", "") or "")


def _ids(value):
    """String IDs accepted by the chat action (and IDs in older object payloads)."""
    out = []
    items = value if isinstance(value, list) else [value] if isinstance(value, (str, dict)) else []
    for item in items:
        candidate = (item.get("id") or item.get("page_id")) if isinstance(item, dict) else item
        candidate = str(candidate or "").strip()
        if candidate and candidate not in out:
            out.append(candidate)
    return out


def _page_workspace(owner, page_id):
    from gamma import workspaces

    ws = workspaces.find_page(owner, page_id)
    if not ws:
        raise ValueError(f"Page or highlight '{page_id}' was not found in a workspace you can access.")
    return ws


def _page_material(owner, page_id):
    """Read a live Gamma page and convert its blocks/annotations to action data."""
    from gamma.annotations import entries as annotation_entries
    from gamma.blocks_store import block_to_dict, fetch_subtree, load_props
    from gamma.db import connect_pages_db

    ws = _page_workspace(owner, page_id)
    with connect_pages_db(ws) as conn:
        root = conn.execute(
            "SELECT content, properties, parent_id FROM unified_blocks WHERE id = ?", (page_id,)
        ).fetchone()
        if not root or root[2] != "root":
            raise ValueError(f"Page '{page_id}' is not a live page.")
        title = str(root[0] or "Untitled").strip()
        root_props = load_props(root[1])
        blocks = [block_to_dict(row) for row in fetch_subtree(conn, page_id)]
        try:
            scope = annotation_entries.resolve_scope(conn, page_id)
            doc = annotation_entries.document(ws, conn, scope, state="all", sources=False)
            annotation_rows = doc.get("entries", [])
        except Exception:
            annotation_rows = []

    children = {}
    for block in blocks:
        children.setdefault(block.get("parent_id"), []).append(block)

    def child_notes(block_id):
        collected = []
        for child in children.get(block_id, []):
            if child.get("kind") == "highlight":
                continue
            value = str(child.get("content") or "").strip()
            if value:
                collected.append(value)
            collected.extend(child_notes(child.get("id")))
        return collected

    text, notes, highlights, figures = [], [], [], []
    for block in blocks:
        if block.get("id") == page_id or block.get("kind") == "page":
            continue
        props = block.get("properties") if isinstance(block.get("properties"), dict) else {}
        content = str(block.get("content") or "").strip()
        page_number = (props.get("pdf_position") or {}).get("pageNumber")
        if block.get("kind") == "highlight":
            quote = str(props.get("quote") or "").strip()
            note_parts = ([content] if content else []) + child_notes(block.get("id"))
            note = "\n".join(dict.fromkeys(note_parts))
            highlights.append({"id": block["id"], "quote": quote, "note": note,
                               "page_title": title, "page_number": page_number})
            if quote:
                notes.append(f"Evidenziato{f' (p. {page_number})' if page_number else ''}: {quote}")
            if note:
                notes.append(f"Nota{f' (p. {page_number})' if page_number else ''}: {note}")
        elif props.get("picture") or props.get("sheet"):
            if content:
                figures.append({"caption": content, "page_number": page_number, "page_title": title})
        elif props.get("text_box") or block.get("kind") == "note":
            if content:
                text.append(content)

    selected_block_ids = {item["id"] for item in highlights}
    for entry in annotation_rows:
        where = entry.get("where") or {}
        quote, note = str(where.get("quote") or "").strip(), str(where.get("note") or "").strip()
        comments = [str(c.get("body") or "").strip() for c in entry.get("comments", []) if isinstance(c, dict)]
        comments = [value for value in comments if value]
        if quote:
            page_number = where.get("page")
            location = f" (p. {page_number})" if page_number else ""
            line = f"Evidenziato{location}: {quote}"
            if line not in notes:
                notes.append(line)
        if note:
            notes.append(f"Nota: {note}")
        notes.extend(f"Commento: {value}" for value in comments)
        block_id = entry.get("block_id")
        if block_id in selected_block_ids:
            for item in highlights:
                if item["id"] == block_id:
                    extra = [note, *comments]
                    item["note"] = "\n".join(dict.fromkeys([item["note"], *(v for v in extra if v)]))
                    break

    page = {"id": page_id, "title": title, "text": "\n\n".join(text),
            "notes": "\n\n".join(dict.fromkeys(notes))}
    doc = root_props.get("doc") if isinstance(root_props.get("doc"), dict) else {}
    pdf_sources = ([{"page_id": page_id, "title": title}]
                   if str(doc.get("format") or "").casefold() == "pdf" else [])
    return page, highlights, figures, pdf_sources


def _all_workspace_pages(owner):
    from gamma import workspaces
    from gamma.blocks_store import root_pages
    from gamma.db import connect_pages_db

    out = []
    seen = set()
    for workspace in workspaces.list_for_user(owner):
        ws = workspace.get("id") if isinstance(workspace, dict) else None
        if not ws:
            continue
        with connect_pages_db(ws) as conn:
            for page_id, info in root_pages(conn).items():
                if page_id not in seen:
                    seen.add(page_id)
                    out.append({"id": page_id, "title": info.get("title") or "Untitled", "workspace": ws})
    return out


def _folder_or_label_pages(owner, scope, value):
    from gamma.blocks_store import LABELS, folder_paths, load_props, root_pages, tree_rows
    from gamma.db import connect_pages_db
    from gamma import workspaces

    if not value:
        raise ValueError(f"The {scope} argument is required for this selection.")
    matches = []
    for workspace in workspaces.list_for_user(owner):
        ws = workspace.get("id") if isinstance(workspace, dict) else None
        if not ws:
            continue
        with connect_pages_db(ws) as conn:
            if scope == "folder":
                paths = folder_paths(conn)
                names = {key: " / ".join(path) for key, path in paths.items()}
                selected = value if value in paths else None
                if not selected:
                    candidates = [key for key, path in names.items()
                                  if path.casefold() == str(value).strip().casefold()
                                  or (path and path.rsplit(" / ", 1)[-1].casefold() == str(value).strip().casefold())]
                    if len(candidates) > 1:
                        raise ValueError(f"Folder '{value}' is ambiguous; use its folder ID.")
                    selected = candidates[0] if candidates else None
                if selected:
                    page_info = root_pages(conn, folder=selected)
                    matches.extend({"id": key, "title": info.get("title") or "Untitled", "workspace": ws}
                                   for key, info in page_info.items())
            else:
                rows = tree_rows(conn, LABELS)
                candidates = [row[0] for row in rows if row[0] == value or str(row[2] or "").casefold() == str(value).strip().casefold()]
                if len(candidates) > 1:
                    raise ValueError(f"Label '{value}' is ambiguous; use its label ID.")
                if candidates:
                    label_id = candidates[0]
                    for page_id, info in root_pages(conn).items():
                        row = conn.execute("SELECT properties FROM unified_blocks WHERE id = ?", (page_id,)).fetchone()
                        props = load_props(row[0]) if row else {}
                        if label_id in (props.get("labels") or []):
                            matches.append({"id": page_id, "title": info.get("title") or "Untitled", "workspace": ws})
    return matches


def _resolve_action_selection(ctx, args):
    """Resolve manifest-level IDs into the object payload build_prompt consumes."""
    from gamma.blocks_store import live_pages
    from gamma.db import connect_pages_db

    resolved = dict(args)
    scope = str(args.get("scope") or "range").lower()
    owner = _action_owner(ctx)
    structured_pages = [p for p in _list(args.get("pages")) if isinstance(p, dict)]
    structured_highlights = [h for h in _list(args.get("highlights")) if isinstance(h, dict)]
    structured_figures = [f for f in _list(args.get("figures")) if isinstance(f, dict)]
    page_ids = [str(item).strip() for item in _list(args.get("pages")) if isinstance(item, str) and item.strip()]
    picked_highlight_ids = _ids(args.get("highlight_ids"))
    if scope == "highlights" and not picked_highlight_ids:
        picked_highlight_ids = [value for value in page_ids if value]
        page_ids = []

    if scope == "page" and args.get("page_id"):
        page_ids = [str(args["page_id"]).strip()]
    elif scope == "range" and args.get("page_id"):
        first_id = str(args["page_id"]).strip()
        last_id = str(args.get("to_page_id") or first_id).strip()
        first_ws, last_ws = _page_workspace(owner, first_id), _page_workspace(owner, last_id)
        if first_ws != last_ws:
            raise ValueError("A page range must be in one workspace.")
        with connect_pages_db(first_ws) as conn:
            ordered = live_pages(conn)
        try:
            left, right = ordered.index(first_id), ordered.index(last_id)
        except ValueError as exc:
            raise ValueError("The page range contains a page that is not available.") from exc
        page_ids = ordered[min(left, right):max(left, right) + 1]

    if scope in ("folder", "label"):
        page_ids = [page["id"] for page in _folder_or_label_pages(owner, scope, args.get(scope))]
    elif scope == "chapter":
        start, end = _norm(args.get("start_marker")), _norm(args.get("end_marker"))
        if not start or not end:
            raise ValueError("Both start_marker and end_marker are required for a chapter selection.")
        candidates = _all_workspace_pages(owner)
        start_index = end_index = None
        for index, candidate in enumerate(candidates):
            page, _, _, _ = _page_material(owner, candidate["id"])
            body = _norm(page.get("text"))
            if start_index is None and start in body:
                start_index = index
            if end in body:
                end_index = index
        if start_index is None or end_index is None or end_index < start_index:
            raise ValueError("The chapter markers were not found in a valid order.")
        page_ids = [page["id"] for page in candidates[start_index:end_index + 1]]

    if picked_highlight_ids:
        highlight_pages = []
        for highlight_id in picked_highlight_ids:
            ws = _page_workspace(owner, highlight_id)
            with connect_pages_db(ws) as conn:
                row = conn.execute("SELECT page_id, kind FROM unified_blocks WHERE id = ?", (highlight_id,)).fetchone()
            if not row or row[1] not in ("highlight", "note"):
                raise ValueError(f"Highlight or note '{highlight_id}' was not found.")
            if row[0] not in highlight_pages:
                highlight_pages.append(row[0])
        page_ids = page_ids or highlight_pages

    if not page_ids and scope not in ("folder", "label", "chapter") and not structured_pages:
        if args.get("page_id"):
            page_ids = [str(args["page_id"]).strip()]

    pages, highlights, figures, pdf_sources = [], list(structured_highlights), list(structured_figures), _pdf_sources(args)
    if structured_pages:
        pages.extend(structured_pages)
    for page_id in dict.fromkeys(page_ids):
        page, page_highlights, page_figures, page_pdfs = _page_material(owner, page_id)
        pages.append(page)
        highlights.extend(page_highlights)
        figures.extend(page_figures)
        pdf_sources.extend(page_pdfs)
    if picked_highlight_ids:
        picked = set(picked_highlight_ids)
        highlights = [item for item in highlights if item.get("id") in picked]
        present = {item.get("id") for item in highlights}
        for highlight_id in picked_highlight_ids:
            if highlight_id in present:
                continue
            ws = _page_workspace(owner, highlight_id)
            from gamma.blocks_store import block_to_dict, fetch_subtree
            from gamma.db import connect_pages_db

            with connect_pages_db(ws) as conn:
                row = conn.execute("SELECT page_id FROM unified_blocks WHERE id = ?", (highlight_id,)).fetchone()
                if not row:
                    continue
                page_id = row[0]
                page_row = conn.execute("SELECT content FROM unified_blocks WHERE id = ? AND parent_id = 'root'", (page_id,)).fetchone()
                block = next((block_to_dict(item) for item in fetch_subtree(conn, page_id)
                              if item[0] == highlight_id), None)
            if block:
                props = block.get("properties") or {}
                highlights.append({"id": highlight_id, "quote": str(props.get("quote") or "").strip(),
                                   "note": str(block.get("content") or "").strip(),
                                   "page_title": str(page_row[0] or "Untitled") if page_row else "Untitled",
                                   "page_number": (props.get("pdf_position") or {}).get("pageNumber")})
    if pages or highlights or figures:
        resolved["pages"] = pages
        resolved["highlights"] = highlights
        resolved["figures"] = figures
        resolved["pdf_sources"] = pdf_sources
        if not resolved.get("selection_label"):
            if len(pages) == 1:
                resolved["selection_label"] = pages[0].get("title") or pages[0].get("id")
            elif pages:
                resolved["selection_label"] = f"{len(pages)} pages"
            elif highlights:
                resolved["selection_label"] = f"{len(highlights)} highlight/note"
    return resolved


def _clip(text, limit):
    text = str(text or "").strip()
    if len(text) <= limit:
        return text, False
    return text[:limit].rstrip(), True


def _highlight_entry(item):
    quote = str(item.get("quote") or "").strip()
    note = str(item.get("note") or "").strip()
    if not (quote or note):
        return None
    entry = "- "
    if item.get("page_title"):
        entry += f"[{item['page_title']}"
        if item.get("page_number"):
            entry += f", p. {item['page_number']}"
        entry += "] "
    if quote:
        entry += f'"{quote}"'
        if note:
            entry += f" — NOTA: {note}"
    else:
        # A note written on the page without highlighted text.
        entry += f"NOTA: {note}"
    return entry


def _figure_entry(item):
    caption = str(item.get("caption") or item.get("text") or item.get("title") or "").strip()
    if not caption:
        return None
    where = ""
    if item.get("page_title"):
        where = f"[{item['page_title']}"
        if item.get("page_number"):
            where += f", p. {item['page_number']}"
        where += "] "
    elif item.get("page_number"):
        where = f"[p. {item['page_number']}] "
    return f"- {where}{caption}"


def _as_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _generation_depth(args):
    depth = _as_int(args.get("depth")) if isinstance(args, dict) else None
    return min(3, max(1, depth if depth is not None else 2))


def _node_budget(args):
    limit = NODE_BUDGETS[_generation_depth(args)]
    requested = _as_int(args.get("max_nodes")) if isinstance(args, dict) else None
    if requested is not None:
        limit = min(limit, max(4, requested))
    return limit


def _truthy(value):
    return value is True or str(value or "").strip().lower() in ("1", "true", "yes", "si", "sì")


def _clean_text(value, limit=120):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:limit]


def _mermaid_text(value, limit=120):
    text = _clean_text(value, limit)
    text = text.replace('"', "'").replace("|", "/").replace("<", "").replace(">", "")
    return text.replace("`", "'")


def _model_json(raw):
    text = _strip_fence(raw)
    if not text:
        return None
    candidates = [text]
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        candidates.append(text[start:end + 1])
    for candidate in candidates:
        try:
            value = json.loads(candidate)
        except (TypeError, ValueError):
            continue
        if isinstance(value, dict):
            return value
    return None


def _normalize_graph(payload, direction):
    if not isinstance(payload, dict):
        raise ValueError("The model did not return a JSON object.")
    raw_groups = payload.get("groups") if isinstance(payload.get("groups"), list) else []
    raw_nodes = payload.get("nodes") if isinstance(payload.get("nodes"), list) else []
    raw_edges = payload.get("edges") if isinstance(payload.get("edges"), list) else []
    groups = []
    group_lookup = {}

    def add_group(ref, label=None):
        key = _clean_text(ref, 80)
        name = _clean_text(label if label is not None else key, 80) or key
        if not key and not name:
            return ""
        for probe in (key, _norm(name)):
            existing = group_lookup.get(probe)
            if existing:
                if key:
                    group_lookup[key] = existing
                return existing
        gid = f"g{len(groups) + 1}"
        groups.append({"id": gid, "label": name or key})
        for probe in (key, _norm(name)):
            if probe:
                group_lookup[probe] = gid
        return gid

    for item in raw_groups:
        if isinstance(item, dict):
            add_group(item.get("id") or item.get("label") or item.get("name"), item.get("label") or item.get("name") or item.get("id"))
        elif isinstance(item, str):
            add_group(item)

    nodes = []
    node_by_id = {}
    label_index = {}
    alias = {}
    merged_nodes = 0
    for index, item in enumerate(raw_nodes):
        if not isinstance(item, dict):
            continue
        label = _clean_text(item.get("label") or item.get("text") or item.get("name"), 100)
        if not label:
            continue
        label = label.replace("**", "").replace("`", "").strip()
        key = _norm(label)
        raw_id = _clean_text(item.get("id") or item.get("key"), 80)
        group_ref = _clean_text(item.get("group") or item.get("cluster"), 80)
        gid = add_group(group_ref, group_ref) if group_ref else ""
        existing_id = label_index.get(key)
        if existing_id:
            merged_nodes += 1
            existing = node_by_id[existing_id]
            if _truthy(item.get("highlight")):
                existing["highlight"] = True
            if not existing.get("group") and gid:
                existing["group"] = gid
            if raw_id:
                alias[raw_id] = existing_id
            continue
        nid = f"n{len(nodes) + 1}"
        node = {
            "id": nid,
            "label": label,
            "group": gid,
            "highlight": _truthy(item.get("highlight")),
        }
        nodes.append(node)
        node_by_id[nid] = node
        label_index[key] = nid
        alias[raw_id or f"node{index}"] = nid

    if not nodes:
        raise ValueError("The model did not return any schema nodes.")

    def resolve(ref):
        key = _clean_text(ref, 80)
        if not key:
            return ""
        if key in alias:
            return alias[key]
        normalized = _norm(key)
        if normalized in label_index:
            return label_index[normalized]
        for raw_id, nid in alias.items():
            if _norm(raw_id) == normalized:
                return nid
        return ""

    edges = []
    seen_edges = set()
    dropped_edges = 0
    missing_labels = 0
    for item in raw_edges:
        if not isinstance(item, dict):
            continue
        source = resolve(item.get("from") or item.get("source") or item.get("a"))
        target = resolve(item.get("to") or item.get("target") or item.get("b"))
        if not source or not target or source == target:
            dropped_edges += 1
            continue
        label = _clean_text(item.get("label") or item.get("relation") or item.get("name"), 80)
        key = (source, target, _norm(label))
        if key in seen_edges:
            continue
        seen_edges.add(key)
        if not label:
            missing_labels += 1
        edges.append({"from": source, "to": target, "label": label})

    used_groups = {node["group"] for node in nodes if node.get("group")}
    groups = [group for group in groups if group["id"] in used_groups]
    warnings = []
    if merged_nodes:
        warnings.append(
            f"Merged {merged_nodes} duplicate node{'s' if merged_nodes != 1 else ''} with the same label."
        )
    if dropped_edges:
        warnings.append(
            f"Discarded {dropped_edges} invalid or circular relation{'s' if dropped_edges != 1 else ''}."
        )
    if missing_labels:
        warnings.append(
            f"{missing_labels} relation{'s' if missing_labels != 1 else ''} missing a label."
        )
    if len(groups) > MAX_GROUPS:
        warnings.append(
            f"There are {len(groups)} groups, above the maximum of {MAX_GROUPS}: consider grouping them differently."
        )
    if not edges:
        warnings.append("No relations recognized: the schema contains concepts only.")
    return {
        "title": _clean_text(payload.get("title") or payload.get("name"), 90),
        "direction": direction,
        "groups": groups,
        "nodes": nodes,
        "edges": edges,
    }, warnings


def _render_mermaid(graph):
    lines = [f"flowchart {graph['direction']}"]
    grouped = set()
    for group in graph["groups"]:
        members = [node for node in graph["nodes"] if node.get("group") == group["id"]]
        if not members:
            continue
        lines.append(f'  subgraph {group["id"]}["{_mermaid_text(group["label"])}"]')
        for node in members:
            lines.append(f'    {node["id"]}["{_mermaid_text(node["label"])}"]')
            grouped.add(node["id"])
        lines.append("  end")
    for node in graph["nodes"]:
        if node["id"] in grouped:
            continue
        lines.append(f'  {node["id"]}["{_mermaid_text(node["label"])}"]')
    for edge in graph["edges"]:
        if edge.get("label"):
            lines.append(f'  {edge["from"]} -->|{_mermaid_text(edge["label"])}| {edge["to"]}')
        else:
            lines.append(f'  {edge["from"]} --> {edge["to"]}')
    highlighted = [node["id"] for node in graph["nodes"] if node.get("highlight")]
    if highlighted:
        lines.append("  classDef gsbhl fill:#fef3c7,stroke:#d97706,color:#111111")
        for nid in highlighted:
            lines.append(f"  class {nid} gsbhl")
    return "\n".join(lines)


def _pdf_sources(args):
    """Sources chosen in the UI: {page_id, title, first, last, pages}."""
    sources = []
    for raw in _list(args.get("pdf_sources")):
        if not isinstance(raw, dict):
            continue
        page_id = str(raw.get("page_id") or "").strip()
        if not page_id:
            continue
        pages = []
        for value in _list(raw.get("pages")):
            number = _as_int(value)
            if number and number > 0:
                pages.append(number)
        sources.append({
            "page_id": page_id,
            "title": str(raw.get("title") or "").strip(),
            "first": _as_int(raw.get("first")),
            "last": _as_int(raw.get("last")),
            "pages": sorted(set(pages)),
        })
    return sources


def _pdf_owner(ctx):
    account = getattr(getattr(ctx, "ai", None), "_account", None)
    return str(getattr(account, "owner", "") or "")


def _pdf_source_text(source, char_limit, owner):
    """Extract text for one Gamma PDF page. Returns (text, error, truncated)."""
    if char_limit <= 0:
        return "", "", False
    try:
        from gamma import pdf_text, workspaces
        from gamma.ai_pictures import page_pdf_path
        from gamma.db import connect_pages_db
    except Exception:
        return "", "internal PDF modules unavailable", False
    if not owner:
        return "", "user not identified", False
    try:
        workspace = workspaces.find_page(owner, source["page_id"])
        if not workspace:
            return "", "page not found in an accessible workspace", False
        with connect_pages_db(workspace) as conn:
            path = page_pdf_path(workspace, conn, source["page_id"])
    except Exception as exc:
        return "", f"unable to read the PDF ({exc})", False
    if not path:
        return "", "no PDF linked to the page", False
    try:
        total = pdf_text.page_count(path)
        if not total:
            return "", "the PDF contains no pages", False
        if source["pages"]:
            numbers = [n for n in source["pages"] if 1 <= n <= total]
            if not numbers:
                return "", "the indicated pages are outside the PDF", False
            ranges = [(n, n) for n in numbers]
        else:
            first = source["first"] if source["first"] is not None else 1
            last = source["last"] if source["last"] is not None else total
            first = max(1, first)
            last = min(total, last)
            if first > last:
                return "", "invalid page range", False
            ranges = [(first, last)]
    except Exception as exc:
        return "", f"unable to open the PDF ({exc})", False

    chunks = []
    used = 0
    truncated = False

    def emit(number, text):
        nonlocal used, truncated
        text = str(text or "").strip()
        if not text:
            return
        piece = f"[pagina fisica {number}]\n{text}\n"
        if used + len(piece) > char_limit:
            remaining = char_limit - used
            if remaining > 80:
                chunks.append(piece[:remaining].rstrip())
                used = char_limit
            truncated = True
            return
        chunks.append(piece)
        used += len(piece)

    try:
        for first, last in ranges:
            for offset, text in enumerate(pdf_text.iter_page_texts(
                    path, max_pages=last, start_page=first, cache=False, ocr=True)):
                emit(first + offset, text)
                if truncated:
                    break
            if truncated:
                break
    except Exception as exc:
        if chunks:
            return "\n".join(chunks).rstrip(), f"partial extraction ({exc})", True
        return "", f"text not extractable ({exc})", False
    return "\n".join(chunks).rstrip(), "", truncated


def build_prompt(args, ctx=None):
    scope, pages, highlights, figures = _selection(args)
    depth = _generation_depth(args)
    budget_nodes = _node_budget(args)
    direction = "LR" if str(args.get("direction", "")).upper() == "LR" else "TB"
    language = _norm(args.get("language")) or "italiano"
    pdf_sources = _pdf_sources(args)
    lines = [
        "Costruisci uno schema concettuale come grafo JSON seguendo le regole. Usa come materiale la selezione qui sotto. Rispondi solo con il JSON.",
        "",
        f"Selezione ({SCOPE_LABELS.get(scope, scope)}): {args.get('selection_label') or 'senza nome'}",
        f"Profondità: {DEPTH[depth]}",
        f"Budget massimo: {budget_nodes} nodi; massimo {MAX_GROUPS} gruppi.",
        f"Direzione richiesta: {direction} (flowchart {direction}).",
        f"Lingua delle etichette: {language}.",
    ]
    if pdf_sources:
        lines.append("Per i PDF è incluso anche il testo estraibile; le pagine sono marcate come [pagina fisica N].")
    if args.get("extra"):
        lines.append("Indicazioni extra dell'utente: " + str(args["extra"]).strip())
    # Space budget: the material must not overflow the prompt limit.
    base = "\n".join(lines)
    budget = max(20_000, MAX_PROMPT_CHARS - len(base) - 8000)
    blocks = []
    used = 0
    truncated = False

    def add(title, body, limit):
        nonlocal used, truncated
        body, cut = _clip(body, limit)
        if not body:
            return 0
        chunk = f"### {title}\n{body}\n"
        if used + len(chunk) > budget:
            truncated = True
            return 0
        used += len(chunk)
        blocks.append(chunk)
        truncated = truncated or cut
        return len(body)

    picked = [entry for entry in (_highlight_entry(item) for item in highlights) if entry]
    if picked:
        add("Highlight e note scelti dall'utente (dai loro priorità nei nodi)", "\n".join(picked), 25_000)

    figure_lines = [entry for entry in (_figure_entry(item) for item in figures) if entry]
    if figure_lines:
        add("Figure (didascalie/testo alternativo; usale per etichette o relazioni, se pertinenti)", "\n".join(figure_lines), 12_000)

    pdf_text_chars = 0
    pdf_sources_used = 0
    if pdf_sources:
        owner = _pdf_owner(ctx)
        per_source = max(4_000, MAX_PDF_TEXT_CHARS // len(pdf_sources))
        for source in pdf_sources:
            remaining = MAX_PDF_TEXT_CHARS - pdf_text_chars
            if remaining <= 0:
                break
            limit = min(remaining, per_source)
            body, error, cut = _pdf_source_text(source, limit, owner)
            if not body:
                continue
            if cut:
                body += "\n(Testo del PDF troncato: usa un intervallo più piccolo per le parti mancanti.)"
            if source["pages"]:
                where = "pagine " + ", ".join(str(n) for n in source["pages"][:12])
                if len(source["pages"]) > 12:
                    where += f" … ({len(source['pages'])} pagine)"
            elif source["first"] is not None or source["last"] is not None:
                where = f"pagine {source['first'] or 1}–{source['last'] or 'fine'}"
            else:
                where = "tutto il PDF"
            title = source["title"] or source["page_id"]
            included = add(f"Testo del PDF «{title}» ({where})", body, limit)
            if included:
                pdf_text_chars += included
                pdf_sources_used += 1

    for page in pages:
        title = str(page.get("title") or page.get("id") or "Pagina").strip()
        text = str(page.get("text") or "").strip()
        notes = str(page.get("notes") or "").strip()
        limit = 60_000 if len(pages) == 1 else 20_000
        body = ""
        if notes:
            body += "Note/highlight della pagina:\n" + notes + "\n\n"
        if text:
            body += "Testo:\n" + text
        if body:
            add(f"{title}" + (f" (pagina {page.get('page')})" if page.get("page") else ""), body, limit)
    if truncated and blocks:
        blocks.append("(Materiale troncato per rispettare il limite del modello: lo schema si basa su ciò che è stato incluso.)\n")
    prompt = base + "\n\n" + "".join(blocks)
    return prompt, direction, len(pages), len(picked), len(figure_lines), pdf_text_chars, pdf_sources_used


def _strip_fence(text):
    text = str(text or "").strip()
    match = re.search(r"`{3,}\s*(?:json|mermaid)?[ \t]*\r?\n(.*?)\r?\n`{3,}\s*$", text, re.DOTALL | re.IGNORECASE)
    if match:
        return match.group(1).strip()
    if text.startswith("```"):
        text = re.sub(r"^```[^\n]*\n", "", text)
        text = re.sub(r"\n```\s*$", "", text)
    return text.strip()


def flowchart(ctx, args):
    if not isinstance(args, dict):
        raise ValueError("Invalid arguments.")
    args = _resolve_action_selection(ctx, args)
    prompt, direction, page_count, highlight_count, figure_count, pdf_text_chars, pdf_sources_used = build_prompt(args, ctx)
    if page_count == 0 and highlight_count == 0 and figure_count == 0 and pdf_text_chars == 0:
        if _pdf_sources(args):
            raise ValueError(
                "No extractable text was found in the selected pages of the PDF (it may be a scan "
                "without OCR), and there are no highlights, notes, or figures: choose other pages or another PDF."
            )
        raise ValueError("Empty selection: choose at least one page, folder, label, or highlight.")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise ValueError("The selection is too large for the model: reduce it.")
    if not getattr(ctx.ai, "available", False):
        raise ValueError(
            "Generating a schema requires AI permission and a model configured in "
            "Settings → AI (and enabled in the extension options)."
        )
    budget = _node_budget(args)
    graph = None
    warnings = []
    parse_failed = False
    over_budget = False
    last_count = 0
    for attempt in range(2):
        suffix = ""
        if attempt:
            if parse_failed:
                suffix = "\n\nATTENZIONE: il tentativo precedente non era JSON valido. Rispondi solo con l'oggetto JSON, senza testo o code fence."
            elif over_budget:
                suffix = (
                    f"\n\nATTENZIONE: lo schema precedente aveva {last_count} nodi, oltre il budget di {budget}. "
                    f"Riduci a massimo {budget} nodi, accorpando i concetti secondari."
                )
        try:
            raw = ctx.ai.text(prompt + suffix, _system_prompt(args, ctx))
        except ctx.ai.Error as exc:
            raise ValueError(str(exc) or "The AI service did not respond.") from exc
        payload = _model_json(raw)
        if payload is None:
            parse_failed = True
            continue
        parse_failed = False
        try:
            candidate, candidate_warnings = _normalize_graph(payload, direction)
        except ValueError:
            parse_failed = True
            continue
        graph = candidate
        warnings = candidate_warnings
        last_count = len(graph["nodes"])
        if last_count > budget:
            over_budget = True
            continue
        over_budget = False
        break
    if graph is None:
        raise ValueError("The model did not return valid JSON: try again.")
    if len(graph["nodes"]) > budget:
        warnings.append(
            f"The schema has {len(graph['nodes'])} nodes, above the budget of {budget}. "
            "Use «Regenerate more concise» to reduce it."
        )
    mermaid = _render_mermaid(graph)
    return {
        "mermaid": mermaid,
        "graph": graph,
        "title": graph.get("title") or "",
        "stats": {
            "nodes": len(graph["nodes"]),
            "edges": len(graph["edges"]),
            "groups": len(graph["groups"]),
            "node_budget": budget,
        },
        "warnings": warnings,
        "blocks_used": page_count,
        "highlights_used": highlight_count,
        "figures_used": figure_count,
        "pdf_text_chars": pdf_text_chars,
        "pdf_sources_used": pdf_sources_used,
    }


def validate(settings):
    if not isinstance(settings, dict):
        raise ValueError("Settings must be an object.")
    out = {}
    if "direction" in settings:
        out["direction"] = "LR" if str(settings["direction"]).upper() == "LR" else "TB"
    if "depth" in settings:
        try:
            out["depth"] = min(3, max(1, int(settings["depth"])))
        except (TypeError, ValueError):
            out["depth"] = 2
    if "language" in settings:
        out["language"] = str(settings["language"])[:40]
    if "system_prompt" in settings:
        value = settings.get("system_prompt")
        if value is not None and not isinstance(value, str):
            raise ValueError("The custom system prompt must be text.")
        value = str(value or "").strip()
        if len(value) > MAX_SYSTEM_PROMPT_CHARS:
            raise ValueError(
                f"The custom system prompt is too long ({len(value)} characters; max {MAX_SYSTEM_PROMPT_CHARS})."
            )
        if value and value != SYSTEM.strip():
            out["system_prompt"] = value
    return out


actions = {"flowchart": flowchart}
