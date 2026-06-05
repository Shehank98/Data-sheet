# Media Plan Cleaner

A media-planning data-cleaning tool. Upload an Excel/CSV of campaign data; the
app auto-detects similar **Media Group** and **Channel** names, lets you
confirm/edit/drag groupings, then builds a pivot report and exports cleaned
Excel files.

- **Backend:** Node.js + Express
- **Frontend:** single static HTML page (vanilla JS, no framework)
- **Excel:** [`xlsx`](https://www.npmjs.com/package/xlsx) (SheetJS), server-side
- **Fuzzy matching:** [`fastest-levenshtein`](https://www.npmjs.com/package/fastest-levenshtein)
- **No database, no disk writes.** Everything lives in server memory per
  session and is discarded after 30 minutes of inactivity.

## Run locally

```bash
npm install
npm start          # listens on http://localhost:3000 (or $PORT)
```

Then open the URL and follow the 5 steps.

## Deploy to Railway

The repo is deploy-ready:

- `npm start` → `node server.js`
- Listens on `process.env.PORT || 3000` (no hardcoded port)
- `Procfile`: `web: node server.js`

Create a new Railway project from this repo; Railway sets `PORT` automatically.
No environment variables are required. (Optional: set `SESSION_SECRET` to a
random string for production.)

## The 5 steps

1. **Upload** — drag-and-drop or click. The first sheet is parsed in-memory.
2. **Map columns** — Year, Media Group, Channel, Schedule Value. Auto-detected
   by fuzzy header matching; the Schedule Value column is validated as numeric
   (a warning is shown if >20% of values are non-numeric).
3. **Group Media Groups** — suggested clusters on the right, ungrouped chips on
   the left. Drag chips between cards / the ungrouped panel, click a chip to
   make it the canonical name, edit the canonical text, remove members or whole
   groups, add empty groups, search the ungrouped list, and re-run
   "Auto-suggest remaining". Confirm to continue.
4. **Group Channels** — identical UX; each channel chip shows its parent
   (cleaned) Media Group for context.
5. **Report & export**
   - **Pivot** — rows: Media Group → Channel, columns: each Year, values: SUM of
     Schedule Value, with per-group subtotals and a grand total. Sortable
     columns, filterable by Media Group.
   - **Full data preview** — first 200 cleaned rows (all original columns; Media
     Group & Channel replaced with canonical names).
   - **Downloads** — "Pivot Report" and "Cleaned Data" `.xlsx`, streamed
     directly (never written to disk).

## Similarity grouping

`lib/similarity.js → suggestGroups(names)`:

1. Normalize each name: trim, lowercase, strip `/[^\w\s]/g`, collapse spaces.
2. Strip common corporate/locale suffix tokens (`Ltd`, `Pvt`, `Limited`,
   `Lanka`, `Sri`, `Company`, …) to form a **core** key.
3. Down-weight boilerplate words (tokens occurring in ≥8% of names) so grouping
   keys on the **distinctive** tokens, not shared filler. This prevents
   different companies that merely share "Media (Pvt) Ltd" from collapsing
   together.
4. Merge a pair when: normalized strings are equal, cores are equal, one core
   contains the other, or ≥60% of distinctive tokens align (with typo-tolerant
   token matching). Cluster transitively with **union-find**.
5. Default canonical = the longest member name. Groups of 2+ are suggested;
   singletons go to "ungrouped" (each becomes its own group at report time).

Runs in well under the 3-second budget (≈40 ms for ~500 unique names).

## Design decisions

- **Export library:** SheetJS (`xlsx`) — same lib used for parsing.
- **Auth:** none (the Railway URL is unprotected).
- **Value columns:** a single Schedule Value column.
- **Sheets:** the first sheet only.

## Notes on memory

The parsed dataset is held in an in-memory map keyed by the Express session id
(`lib/store.js`) rather than inside the session object — this avoids
`express-session`'s MemoryStore serializing tens of thousands of rows on every
request. Entries auto-expire 30 minutes after the last request and are swept
periodically. Nothing is ever written to the filesystem.
