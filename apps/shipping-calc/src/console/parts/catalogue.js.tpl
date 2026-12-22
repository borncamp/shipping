// --- Catalogue --------------------------------------------------------------

// Read-only, and that is a scope decision rather than an omission: no `<input>`,
// no `oninput`, no PUT. Editing an imported row means writing an overlay row,
// which is C2b-ii (docs/contracts/ui.md, "The Catalogue tab").
//
// The Worker does the merging. A merge written here would typecheck under
// scripts/typecheck-console.sh, pass the whole suite, skip the GID anchor check
// and be invisible to the one rule standing between a raw read and stale data —
// so this file names no overlay table, parses no stored edit, and only ever
// renders what GET /catalogue/products already merged (ui.md invariant 39,
// obligation 16; catalogue.md I-27).
let catalogue = null;

function renderCatalogue() {
  const section = el("section");
  section.append(el("p", { className: "hint" },
    "Imported catalogue rows — not the tagged products the Coverage tab counts."));

  const msg = el("span", { id: "catMsg" });
  section.append(el("div", { className: "bar" },
    el("button", {
      className: "act primary", onclick: async () => {
        status($("catMsg"), "Loading…");
        // Coverage's handling, not Logs'. Logs has no catch at all, so a failed
        // refresh there is an unhandled rejection the operator never sees — and
        // the two failures this tab exists to surface (the catalogue ledger or
        // the overlay ledger never applied) are both one command to fix, with
        // the command in the message (ADR 0038).
        // A failure DROPS the last answer, and that is the batch's own rule
        // turned on itself: keeping it left "the catalogue tables exist and
        // hold no rows" on screen directly under the red remedy that proves it
        // false, so both empty states were asserted at once. Render first, then
        // write the message: render() replaces the subtree, and $("catMsg")
        // resolves after it (integrator pass 2, ui.md invariant 38).
        try { catalogue = await api("/catalogue/products"); render(); }
        catch (e) { catalogue = null; render(); status($("catMsg"), e.message, false); }
      },
    }, catalogue ? "Reload catalogue" : "Load catalogue"),
    msg,
  ));

  // Nothing on mount, like both other data tabs. Not the empty state either:
  // "nothing imported" is something the route SAID, and it must not be what an
  // unclicked button or a failed load looks like.
  if (!catalogue) return section;

  const rows = catalogue.products;
  if (!Array.isArray(rows)) {
    // The route answers `{products: [...]}` or a 500. Anything else means the
    // two ends disagree, and rendering zero rows for it would read exactly like
    // an empty catalogue.
    section.append(el("div", { className: "warn" },
      "The catalogue route answered without a products list: " +
      JSON.stringify(catalogue).slice(0, 200)));
    return section;
  }

  if (rows.length === 0) {
    // Never "0 products" and never "empty": the tables ship empty and the
    // importer (A3) has not run, while the live store has 314 products. A count
    // on its own is indistinguishable from a catalogue someone deleted
    // (catalogue.md obligation 4, ui.md invariant 38).
    section.append(el("div", { className: "card" },
      el("strong", {}, "Nothing imported yet."),
      el("p", { className: "hint" },
        "The catalogue tables exist and hold no rows. The importer (A3) has not " +
        "run against this database, so there is nothing here to show — this is " +
        "day one, not a fault."),
    ));
    return section;
  }

  section.append(el("div", { className: "row" },
    el("strong", {}, rows.length + (rows.length === 1 ? " imported row" : " imported rows")),
    el("span", { className: "status" }, "with any local edits already applied")));

  const table = el("table");
  table.append(el("thead", {}, el("tr", {},
    el("th", {}, "Title"),
    el("th", {}, "Handle"),
    el("th", {}, "Status"),
    el("th", {}, "Type"),
    el("th", {}, "Tags"),
    el("th", {}, "Imported"),
    el("th", {}, "Origin"))));

  const body = el("tbody");
  for (const row of rows) {
    body.append(el("tr", {},
      el("td", {}, row.title),
      el("td", {}, el("code", {}, row.handle)),
      el("td", {}, row.status),
      // 45 of the 314 live products carry an empty product_type, so the blank
      // is the common case and has to read as blank rather than as missing.
      el("td", {}, row.product_type || "—"),
      el("td", {}, catalogueTags(row.tags_json).join(", ") || "—"),
      el("td", { className: "status" }, catalogueWhen(row.synced_at)),
      // A locally born row (no Shopify GID) is C2's outright and behaves
      // differently on every write path, so it is labelled before there is a
      // write path to be surprised by.
      el("td", { className: "status" }, row.shopify_gid ? "" : "born here")));
  }
  table.append(body);
  section.append(el("div", { className: "scroll" }, table));
  return section;
}

/** `tags_json` is a JSON array in a TEXT column. Anything else is shown as-is. */
function catalogueTags(text) {
  try {
    const tags = JSON.parse(text || "[]");
    return Array.isArray(tags) ? tags : [String(text)];
  } catch (e) {
    return [String(text)];
  }
}

/** `synced_at` is unixepoch SECONDS, ours, not Shopify's timestamp. */
function catalogueWhen(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleDateString() : "—";
}
