# Reddit Homebrew Offline Index: retrieval and search playbook

Tested from the box on Fri Dec 25, 2026 (PT).

## 1. What works and what is blocked

| Endpoint | From the box (curl / Python) | Through the agent WebFetch tool |
|---|---|---|
| `https://www.reddit.com/r/<sub>/new.json` | 403 (HTML block page), with script or browser User-Agent | Works. Response is cut at about 100 KB, so use `limit=8` to `10` per page and follow `after` |
| `https://www.reddit.com/r/<sub>/comments/<id>.json?sort=old` | 403 | Works. Returns the post plus comments, including OP's rules comment, `body_html` links, and gallery `media_metadata` |
| `https://api.reddit.com/...` | 403 | not needed |
| `https://www.reddit.com/<sub>.rss`, `new/.rss`, `search.rss` | 404 "Not Found" atom feed or 429 rate limit | 404 |
| `https://old.reddit.com/...` | 302 to `/login/?reason=lor2` | 403 |
| `https://www.reddit.com/r/<sub>/search.json?...` | 403 | timed out in testing |
| `https://i.redd.it/<media>` (full images) | 200 with a browser User-Agent | n/a |
| `https://preview.redd.it/...` | 200 only with the signed `?s=` URL from the JSON; unsigned gets 403 | n/a |
| PullPush archive API | 429, "does not provide free scraping resources" | n/a |
| Arctic Shift archive API | 500 "Technical difficulties" | n/a |
| Web search (`site:reddit.com ...`) | n/a | Works for discovery; result snippets sometimes include OP comment text |

OCR: `tesseract` was not installed at first; `sudo apt-get update && sudo apt-get install -y tesseract-ocr` installed tesseract 5.5.0. `tesseract <image> out --psm 3` reads stat-block pages well, with mistakes on stylized titles, accented names, and multi-column pages. Viewing the downloaded image and correcting the OCR output gives the checked transcription saved in `transcripts/<post_id>.txt`.

## 2. Finding posts

Discovery by listing (works through WebFetch):

1. `https://www.reddit.com/r/TheGriffonsSaddlebag/new.json?limit=10` then `&after=t3_<last id>`. Item posts have titles like `{The Griffon's Saddlebag} <Name> | Weapon (whip)` and flairs like `Weapon - Rare A*` (`A*` = requires attunement). Skip flairs `Saddleday`, `Question`, `Item Discussion`, `Item Search`, `Vacation/Community Feature` unless wanted.
2. Same listing for `r/bettermonsters`, `r/dndmonsters`, `r/UnearthedArcana`, `r/DnDHomebrew` (use `limit=4` to `6`; its posts are long), `r/Loottavern`, `r/SpectreCreations`.
3. Save each candidate's `https://www.reddit.com/r/<sub>/comments/<id>.json?sort=old&limit=40` to `raw/posts/<id>.json`.

Discovery by web search (when listings are not enough):

- `site:reddit.com/r/TheGriffonsSaddlebag "requires attunement"`
- `site:reddit.com "Wondrous item" "requires attunement" homebrew`
- `site:reddit.com/r/UnearthedArcana "Wondrous item" "requires attunement"`
- `site:reddit.com/r/dndmonsters "Armor Class" "Hit Points" "Challenge"`
- `site:reddit.com/r/Loottavern stat block`

Classification heuristics (implemented in `fetch_index.py`):

1. `text_in_post`: post `selftext` is over 200 characters and contains at least 2 rules markers (`requires attunement`, `Wondrous item`, `Weapon (`, `Armor (`, `Rune (`, `Armor Class`, `Hit Points`, `Challenge N`, `CR N`, `Actions`, rarity words).
2. `text_in_comment`: an OP-authored comment (top-level preferred, highest score) over 150 characters with at least 2 markers. This is the Griffon's Saddlebag pattern. On r/UnearthedArcana, `u/unearthedarcana_bot` posts a pointer to OP's comment; the pointer is kept in `bot_pointers`.
3. `image_gallery`: Reddit gallery post (`gallery_data`) with no rules text in body or OP comment.
4. `image_only`: single `i.redd.it` image post with no rules text in body or OP comment.

## 3. Creators checked

- r/TheGriffonsSaddlebag, u/griff-mac: image post, full item text in OP's top comment. Consistent across the Dec 2026 items sampled.
- r/dndmonsters, u/Gerhartus: full monster stat block in the post body (text_in_post).
- r/bettermonsters, u/Oh_Hi_Mark_ (Conflux Creatures): gallery stat blocks, OP comment is commentary plus Homebrewery/Patreon links (image_gallery).
- r/dndmonsters, u/InspiredArcana: gallery pages with lore and stat block (image_gallery).
- r/UnearthedArcana, u/Josemi993 (Jhamkul's Forge): gallery item card; the bot's pointer comment links an OP comment that came back empty (image_gallery).
- r/SpectreCreations, u/TheArenaGuy: gallery cover + rune card (image_gallery). Last posts are from 2023.
- r/Loottavern, u/Agginmad: gallery posts; the sampled Hivebound Captain gallery mixes stat block and item art on one page, so OCR is noisy. Saved in raw but not included in the 15-entry sample.

## 4. Incremental runs

```
python3 fetch_index.py                 # incremental (default)
python3 fetch_index.py --incremental
python3 fetch_index.py --full          # rebuild every record from raw/posts
python3 fetch_index.py --refresh-id 1yr3v2m
python3 fetch_index.py --render-only   # regenerate index.md and index.html
python3 fetch_index.py --probe         # re-test endpoints, writes probe_results.json
python3 fetch_index.py --include-unlisted
```

Later run:

1. Fetch the listing pages newer than `state.json` -> `sources["r/<sub>/new"].last_seen_id`.
2. Save new post JSON files into `raw/posts/`.
3. Add new ids to `sources.json` `include_ids` (or run with `--include-unlisted`).
4. Run `python3 fetch_index.py --incremental`.

State in `state.json`: `seen_ids` (post ids), per-subreddit `last_seen_id`, `last_seen_fullname`, `last_seen_posted_utc`, `last_run_utc`, image download status, OCR status, and a log of the last 50 runs. Records are keyed by Reddit post id. Cached images under `images/` and OCR text under `ocr/` are reused, not re-downloaded. `index.md` and `index.html` are regenerated from `index.json` on every run.


## 5. Filtering by creator: `--creator`

`--creator <handle>` is repeatable and case-insensitive, and accepts the handle with or without `u/` (also `/u/`).

- During indexing (`--incremental`, `--full`, `--refresh-id`): only raw posts by the named creator(s) are added or refreshed. Posts by other creators are skipped and counted as "raw posts skipped (other creator)". Existing records by other creators stay in the index, so the full index is not reduced.
- With `--render-only`: writes a creator-filtered copy to `creator_views/<handle>.json`, `.md`, and `.html` and leaves `index.json`, `index.md`, and `index.html` unchanged.

```
python3 fetch_index.py --incremental --creator griff-mac
python3 fetch_index.py --incremental --creator u/Gerhartus --creator GRIFF-MAC
python3 fetch_index.py --full --creator Oh_Hi_Mark_
python3 fetch_index.py --render-only --creator u/Gerhartus
```

Tested Dec 25, 2026: `--creator u/Gerhartus` matched 2 indexed records, `--creator griff-mac` matched 9, and both together matched 11. `--full --creator Oh_Hi_Mark_` refreshed 1 record. Every run kept all 15 records.

`index.html` has a Creator dropdown ("All creators" plus each unique creator in `index.json`) next to the format, subreddit, type, and rarity/CR filters.

