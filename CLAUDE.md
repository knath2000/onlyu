## Code navigation

For structural questions (definitions, callers, call chains, impact of a change), use the codebase-memory-mcp tools before grep. Use grep for literal text and config values. If the server is unavailable or the project isn't indexed, fall back to grep and file reads.

## Project memory

At the start of every new chat, before other work, query the official memory MCP server (the knowledge graph tool `mcp__memory__search_nodes`) for the current codebase/project by its folder or project name, then open any related entities. If the server is unavailable or returns nothing, say so briefly and continue.

## Agent skills

### Issue tracker

Issues and specs are local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default roles, recorded on each ticket's `Status:` line. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
