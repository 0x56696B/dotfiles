---
name: wiki-query
description: Use when the user asks a question the wiki can answer, about NESO, ClearRoute, a project, a task, a person, or a past event. Picks pages from the folder lists, cites pages, and files durable answers as notes.
---

## When
Trigger on a question about a project, a task, a person, an org, or a past event.
Trigger when the user asks to look something up in the wiki.

## Inputs
- The user's question.
- Optional hints: a project name, a person name, a date range, or a topic.

## Steps
1. List the folders that match the question, for example `vault://_/projects/`, `vault://_/decisions/`, and `vault://_/notes/`. Pick candidate pages by file name.
2. Search the vault for extra matches with one specific word: `vault://_/?op=search&q=<word>`. Then try a synonym. Do not search with a phrase.
3. Read each candidate page in full before you use it.
4. Check `vault://_/<page>?op=backlinks` and `?op=links` on key pages for related pages.
5. Follow wikilinks into related pages until you can answer the question.
6. Build the answer from page content only. Never state a fact without a source page.
7. Cite each claim with a wikilink to its source page.
8. Judge whether the answer is durable: a reusable synthesis, not a one-off fact.
9. If the answer is not durable, give the answer and stop.
10. If the answer is durable, create or update a note page at `vault://_/notes/<slug>.md` from `vault://_/templates/note.md`.
11. See `vault://_/schema.md` for the note field table.
12. Set `projects` and `topics` to match the question. Set `updated` to today's date.
13. Write the answer in the body, with a wikilink for each cited page.
14. Add or update the note entry in `vault://_/index.md`, under the Notes heading.
15. Append a log entry to `vault://_/log.md`.

## Writes
| Page or file | Fields or content changed |
|---|---|
| `vault://_/notes/<slug>.md` (only for a durable answer) | `type`, `projects`, `topics`, `updated`, `created`, body with citations |
| `vault://_/index.md` (only for a durable answer) | new or updated entry under the Notes heading |
| `vault://_/log.md` (only for a durable answer) | one new entry appended |

## Log
Append this entry to `vault://_/log.md`, only when you file a note:
```
## [YYYY-MM-DD] query | <question or note title>
- Answered: <question, in a few words>. Cited: <source pages>.
- Filed note: <note page>.
```
