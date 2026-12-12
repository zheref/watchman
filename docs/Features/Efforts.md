# Efforts

The **Efforts** tab follows **Start** in the web pivot and opens `/efforts`. Dashboard links of
the form `/efforts?effort=<id>` open the matching folded effort. **All efforts** returns to the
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
    Local -->|No| Read["Show read-only links"]
    Local -->|Yes| Shortcuts["Offer eligible Finder, New and Resume actions"]
    Shortcuts --> Confirm["Confirm the target and submit the action"]
    Confirm --> Verify["Server validates access and target before launch"]
```

The board checks access through `/api/efforts/access` before requesting `/api/efforts`. It
polls every minute and every two seconds while collecting remaining sources. Available efforts
can appear during collection. A complete empty collection shows zero counts, while an incomplete
empty collection reports collecting or unavailable data. A failed refresh labels any visible
previous collection with its collection time. See [Effort sources](../effort-sources.md).

Finder opens a registered checkout. New uses the repository's verified primary checkout,
including for eligible issues and pull requests without a linked worktree. Resume opens an
eligible observed session. The gateway requires privileged localhost access and same-origin
confirmation for launches. See [Almighty controls](../effort-controls.md).
