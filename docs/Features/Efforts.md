# Efforts

The **Efforts** tab follows **Start** in the web pivot and opens `/efforts`. Links of the form
`/efforts?effort=<id>` open the matching folded effort. The Efforts tab is additive: Start and the
Attention, Flow, Spend and Metrics drill-downs keep reading the saved snapshot and never depend on
the live collection, so an Efforts outage cannot blank them. **All efforts** returns to the
board, which supports project families, filters, tile/list/panorama views, and older history.

```mermaid
flowchart TD
    Open["Open the board or an effort link"] --> Access{"Authenticated gateway access?"}
    Access -->|No| Gateway["Show gateway access message"]
    Access -->|Yes| Feed["Request the live collection and fold related records"]
    Feed --> State{"Matching efforts available?"}
    State -->|Yes| Display["Render available efforts and collection health"]
    State -->|Empty or incomplete| Status["Show confirmed empty, collecting, or No data"]
    Display --> Local{"Privileged localhost access?"}
    Local -->|No| Read["Show shared read-only links"]
    Local -->|Yes| Private["Also show private local detail, still read-only"]
```

The board checks access through `/api/efforts/access` before requesting `/api/efforts`. It
polls every minute and every two seconds while collecting remaining sources. Available efforts
can appear during collection. A complete empty collection shows zero counts, while an incomplete
empty collection reports collecting or unavailable data. A failed refresh labels any visible
previous collection with its collection time. See [Effort sources](../effort-sources.md).

Almighty is strictly read-only. Effort shortcuts open GitHub pull requests, issues and
branches; nothing on the board changes GitHub, Git worktrees or local sessions. Privileged
localhost access adds private local detail, such as checkout paths, unpublished branch names
and session rows, without adding any action. The LAN HTTPS listener accepts only `GET` and
`HEAD`, and the Efforts API exposes only `GET` routes.
