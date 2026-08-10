# Feedback board

One page listing every page-feedback vote across the doodesch.de sites: newest first, with a time window,
and the reason folded into the row it belongs to.

## Why this exists

Umami collects the votes correctly and shows them nowhere in one piece. Its Events screen needs a tab, an
event chosen from a dropdown and a date range set on every visit; it shows one event name at a time; and
none of that survives a bookmark. Boards cannot read custom event properties at all. This reads Umami's
API and renders the table that was missing.

It stores nothing. Umami already has the data, and a second copy would be a second thing to back up and a
second version of the truth.

## Run it

```bash
UMAMI_PASSWORD=... BOARD_USER=you BOARD_PASSWORD=... node server.mjs
```

| Variable | |
|---|---|
| `UMAMI_URL` | default `https://stats.doodesch.de` |
| `UMAMI_USER` | default `admin` |
| `UMAMI_PASSWORD` | required |
| `BOARD_USER`, `BOARD_PASSWORD` | required - basic auth for this page. Without them it refuses to start rather than serving your feedback to the internet. |
| `PORT` | default 3000 |

`/health` answers without auth, for the container healthcheck.

## What it shows

A row per vote: when, thumb, page, and the reason if one was given. A thumbs-down with no reason means the
visitor closed the follow-up question - that is information too, not a gap.

Sites appear by having feedback events; nothing lists them here.

## Where the votes come from

`public/feedback.js` in the ScheduleOne-Docs repository, which any doodesch.de site can include. It sends
`page-feedback {helpful, path}` and, after a thumbs-down, `page-feedback-reason {reason, path}`.
