#!/usr/bin/env python3
"""
Reddit homebrew offline index builder.

Builds index.json / index.md / index.html from Reddit post+comment JSON snapshots
saved under raw/posts/*.json (each file is either one Reddit
[post_listing, comments_listing] pair, or a dict {post_id: pair}).

Why snapshots? From this machine, direct requests to Reddit's JSON endpoints return
HTTP 403, RSS returns 404/429, and old.reddit.com redirects to a login page.
The public post JSON (https://www.reddit.com/r/<sub>/comments/<id>.json) *is*
readable through the agent's WebFetch tool, so the working loop is:
  1. discover posts (listing JSON via WebFetch, limit<=10 per page, or web search)
  2. save each post's .json to raw/posts/<id>.json
  3. run this script (incremental by default)

Usage:
  python3 fetch_index.py                 # incremental (default): add unseen posts only
  python3 fetch_index.py --incremental
  python3 fetch_index.py --full          # rebuild every record from raw snapshots
  python3 fetch_index.py --refresh-id 1yr3v2m [--refresh-id ...]
  python3 fetch_index.py --probe         # test Reddit endpoints from this machine
  python3 fetch_index.py --render-only   # just regenerate index.md/index.html
  python3 fetch_index.py --include-unlisted
  python3 fetch_index.py --creator griff-mac [--creator u/Gerhartus]   # only add/refresh these creators' posts
  python3 fetch_index.py --render-only --creator u/Gerhartus          # filtered view in creator_views/, main index untouched
"""
import argparse, datetime as dt, glob, html, json, os, re, shutil, subprocess
from zoneinfo import ZoneInfo

BASE = os.path.dirname(os.path.abspath(__file__))
RAW_POSTS = os.path.join(BASE, "raw", "posts")
IMG_DIR = os.path.join(BASE, "images")
OCR_DIR = os.path.join(BASE, "ocr")
TR_DIR = os.path.join(BASE, "transcripts")
INDEX_JSON = os.path.join(BASE, "index.json")
INDEX_MD = os.path.join(BASE, "index.md")
INDEX_HTML = os.path.join(BASE, "index.html")
STATE = os.path.join(BASE, "state.json")
CONFIG = os.path.join(BASE, "sources.json")
PT = ZoneInfo("America/Los_Angeles")
BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
SCRIPT_UA = "linux:homebrew-index:v0.1 (personal offline reference)"

RULES_MARKERS = [
    r"requires attunement", r"\bwondrous item\b", r"\bweapon \(", r"\barmou?r \(", r"\brune \(",
    r"armor class", r"\bhit points\b", r"\bchallenge \d", r"\bCR ?\d", r"\bactions\b",
    r"\buncommon\b|\bcommon\b|\bvery rare\b|\brare\b|\blegendary\b|\bartifact\b",
]
MARKER_RE = re.compile("|".join(RULES_MARKERS), re.I)


def now_utc():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def load_json(path, default):
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def iter_raw_posts():
    for path in sorted(glob.glob(os.path.join(RAW_POSTS, "*.json"))):
        try:
            obj = load_json(path, None)
        except Exception as e:
            print("  ! cannot read %s: %s" % (path, e))
            continue
        pairs = [obj] if isinstance(obj, list) else [v for v in obj.values() if isinstance(v, list)] if isinstance(obj, dict) else []
        for pair in pairs:
            try:
                post = pair[0]["data"]["children"][0]["data"]
                comments = pair[1]["data"]["children"] if len(pair) > 1 else []
            except Exception:
                continue
            yield post, comments, path


def walk_comments(children, depth=0):
    for c in children:
        if c.get("kind") != "t1":
            continue
        yield c["data"], depth
        rep = c["data"].get("replies")
        if isinstance(rep, dict):
            yield from walk_comments(rep["data"]["children"], depth + 1)


A_RE = re.compile(r'<a\s[^>]*href="([^"]+)"[^>]*>(.*?)</a>', re.S | re.I)
BARE_RE = re.compile(r'(?<!["\(])\bhttps?://[^\s<>\)\]]+')


def extract_links(body_html, body_md, where):
    out = []
    h = html.unescape(body_html or "")
    for url, label in A_RE.findall(h):
        url = html.unescape(url)
        if url.startswith("/"):
            url = "https://www.reddit.com" + url
        label = html.unescape(re.sub(r"<[^>]+>", "", label)).replace("\xa0", " ").strip()
        out.append({"label": label or url, "url": url, "found_in": where})
    seen = {l["url"] for l in out}
    for url in BARE_RE.findall(body_md or ""):
        url = url.rstrip(".,;")
        if url not in seen:
            out.append({"label": url, "url": url, "found_in": where})
            seen.add(url)
    return out


def dedupe_links(links):
    seen, out = set(), []
    for l in links:
        if l["url"] in seen:
            continue
        seen.add(l["url"])
        out.append(l)
    return out


def image_sources(post):
    res = []
    if post.get("gallery_data") and post.get("media_metadata"):
        for item in post["gallery_data"]["items"]:
            m = item["media_id"]
            v = post["media_metadata"].get(m, {})
            ext = (v.get("m") or "image/jpeg").split("/")[-1]
            s = v.get("s") or {}
            res.append({"media_id": m, "reddit_url": "https://i.redd.it/%s.%s" % (m, ext),
                        "preview_url": html.unescape(s.get("u") or s.get("gif") or ""),
                        "width": s.get("x"), "height": s.get("y"),
                        "caption": item.get("caption"), "outbound_url": item.get("outbound_url"), "ext": ext})
    elif (post.get("url") or "").startswith("https://i.redd.it/"):
        u = post["url"]
        prev = ""
        try:
            prev = html.unescape(post["preview"]["images"][0]["source"]["url"])
        except Exception:
            pass
        res.append({"media_id": u.rsplit("/", 1)[-1].rsplit(".", 1)[0], "reddit_url": u, "preview_url": prev,
                    "ext": u.rsplit(".", 1)[-1], "caption": None, "outbound_url": None})
    return res


def curl(url, dest, ua=None):
    cmd = ["curl", "-s", "-L", "-m", "40", "-o", dest, "-w", "%{http_code} %{content_type}"]
    if ua:
        cmd += ["-A", ua]
    return subprocess.run(cmd, capture_output=True, text=True).stdout.strip()


def is_image_file(path):
    if not os.path.exists(path) or os.path.getsize(path) < 100:
        return False
    with open(path, "rb") as f:
        head = f.read(12)
    return head.startswith(b"\x89PNG") or head.startswith(b"\xff\xd8") or head[:4] == b"RIFF" or head.startswith(b"GIF8")


def download_images(pid, srcs, state, force=False):
    os.makedirs(IMG_DIR, exist_ok=True)
    results = []
    for n, s in enumerate(srcs, 1):
        dest = os.path.join(IMG_DIR, "%s_%d.%s" % (pid, n, s["ext"]))
        rel = os.path.relpath(dest, BASE)
        status = "cached"
        if force or not is_image_file(dest):
            st = curl(s["reddit_url"], dest, BROWSER_UA)
            status = "i.redd.it " + st
            if not is_image_file(dest) and s.get("preview_url"):
                st2 = curl(s["preview_url"], dest)
                status += "; preview.redd.it " + st2
            if not is_image_file(dest):
                status += "; FAILED"
        ok = is_image_file(dest)
        results.append({"page": n, "media_id": s.get("media_id"), "reddit_url": s.get("reddit_url"),
                        "preview_url": s.get("preview_url"), "caption": s.get("caption"), "outbound_url": s.get("outbound_url"),
                        "local_path": rel if ok else None, "download_status": status})
        state.setdefault("images", {})["%s_%d" % (pid, n)] = {
            "local_path": rel if ok else None, "status": "downloaded" if ok else "failed", "detail": status, "checked_utc": now_utc()}
    return results


def run_ocr(pid, images, state, force=False):
    os.makedirs(OCR_DIR, exist_ok=True)
    pages = []
    if not shutil.which("tesseract"):
        return pages, "tesseract not installed"
    for im in images:
        if not im.get("local_path"):
            continue
        base = os.path.splitext(os.path.basename(im["local_path"]))[0]
        txt = os.path.join(OCR_DIR, base + ".txt")
        if force or not os.path.exists(txt):
            subprocess.run(["tesseract", os.path.join(BASE, im["local_path"]), os.path.join(OCR_DIR, base), "--psm", "3"], capture_output=True)
        text = open(txt, encoding="utf-8").read().strip() if os.path.exists(txt) else ""
        pages.append({"page": im["page"], "image": im["local_path"], "ocr_file": os.path.relpath(txt, BASE), "text": text, "words": len(text.split())})
        state.setdefault("ocr", {})[base] = {"status": "done" if os.path.exists(txt) else "failed", "words": len(text.split()), "checked_utc": now_utc()}
    return pages, "tesseract"


def marker_score(text):
    return len(set(m.group(0).lower() for m in MARKER_RE.finditer(text or "")))


def find_op_rules_comment(post, comments):
    op = post.get("author")
    cands, bot_links = [], []
    for d, depth in walk_comments(comments):
        if d.get("author") == op:
            cands.append((d, depth))
        if d.get("author") in ("unearthedarcana_bot",) and op and op in (d.get("body") or ""):
            bot_links += extract_links(d.get("body_html"), d.get("body"), "bot comment (pointer to OP comment)")
    best = None
    for d, depth in cands:
        sc = marker_score(d.get("body"))
        if sc >= 2 and len(d.get("body") or "") > 150:
            key = (depth == 0, d.get("score") or 0, sc)
            if best is None or key > best[0]:
                best = (key, d)
    return (best[1] if best else None), bot_links, cands


RAR = r"(common|uncommon|rare|very rare|legendary|artifact|varies)"


def parse_metadata(text, title, flair):
    meta = {"category": None, "rarity": None, "attunement": None, "cr": None, "type_line": None}
    lines = [re.sub(r"[*_]", "", l).strip() for l in (text or "").splitlines()]
    lines = [l for l in lines if l]
    for i, l in enumerate(lines[:14]):
        m = re.match(r"^(Wondrous item|Weapon|Armor|Armour|Ring|Rod|Staff|Wand|Potion|Scroll|Rune|Ammunition)\b\s*(\([^)]*\))?\s*,\s*" + RAR + r"\b(.*)$", l, re.I)
        if m:
            meta["type_line"] = l
            meta["category"] = (m.group(1) + (" " + m.group(2) if m.group(2) else "")).strip()
            meta["rarity"] = m.group(3).lower()
            nxt = lines[i + 1] if i + 1 < len(lines) else ""
            att = re.search(r"\((requires attunement[^)]*)\)", (m.group(4) or "") + " " + nxt, re.I)
            meta["attunement"] = att.group(1) if att else "no attunement listed"
            break
    if not meta["category"]:
        for l in lines[:20]:
            m = re.match(r"^((?:Tiny|Small|Medium|Large|Huge|Gargantuan)(?: or (?:Tiny|Small|Medium|Large|Huge|Gargantuan))?)\s+([A-Za-z]+(?: \([^)]*\))?)\s*(?:,\s*(.*))?$", l)
            if m:
                meta["category"] = "Monster"
                meta["type_line"] = l
                break
    blob = (text or "") + "\n" + (title or "")
    m = re.search(r"\bChallenge\s+(\d+(?:/\d+)?)", blob) or re.search(r"\bCR\s*(\d+(?:/\d+)?)", blob)
    if m:
        meta["cr"] = m.group(1)
    if not meta["category"] and flair:
        meta["category"] = re.sub(r"\s*-\s*.*$", "", flair).strip() or None
    if not meta["rarity"] and flair:
        m = re.search(RAR, flair, re.I)
        if m:
            meta["rarity"] = m.group(1).lower()
    if meta["attunement"] is None and flair and "A*" in flair:
        meta["attunement"] = "requires attunement (from flair A*)"
    if not meta["category"] and meta["cr"] and re.search(r"^(ACTIONS|TRAITS|Actions|Traits)\b|Armor Class|\bAC \d", text or "", re.M):
        meta["category"] = "Monster"
        m = re.search(r"^Type\s+(.+)$", text or "", re.M)
        if m:
            meta["type_line"] = "Type " + m.group(1).strip()
    if meta["category"] == "Monster":
        meta["rarity"] = None
        meta["attunement"] = None
    return meta


def build_record(post, comments, cfg, state, force_images=False):
    pid = post["id"]
    op = post.get("author")
    permalink = "https://www.reddit.com" + post["permalink"]
    selftext = post.get("selftext") or ""
    op_rules, bot_links, op_comments = find_op_rules_comment(post, comments)
    imgs_src = image_sources(post)
    override = (cfg.get("format_overrides") or {}).get(pid)

    if override:
        fmt = override
    elif marker_score(selftext) >= 2 and len(selftext) > 200:
        fmt = "text_in_post"
    elif op_rules is not None:
        fmt = "text_in_comment"
    elif post.get("gallery_data"):
        fmt = "image_gallery"
    elif imgs_src:
        fmt = "image_only"
    else:
        fmt = "unknown"

    links = extract_links(post.get("selftext_html"), selftext, "post body")
    op_comment_texts = []
    for d, depth in op_comments:
        links += extract_links(d.get("body_html"), d.get("body"), "OP comment " + str(d.get("name")))
        op_comment_texts.append({"id": d.get("name"), "permalink": "https://www.reddit.com" + d.get("permalink", ""),
                                 "score": d.get("score"), "depth": depth, "body": d.get("body")})
    for s in imgs_src:
        if s.get("outbound_url"):
            links.append({"label": s.get("caption") or "gallery outbound link", "url": s["outbound_url"], "found_in": "gallery image"})
    links = dedupe_links(links)

    rules_text, rules_source, ocr_pages, images = "", None, [], []
    if fmt == "text_in_post":
        rules_text, rules_source = selftext.strip(), "post body (selftext)"
    elif fmt == "text_in_comment" and op_rules is not None:
        rules_text = op_rules["body"].strip()
        rules_source = "OP comment https://www.reddit.com" + op_rules.get("permalink", "")
    if imgs_src:
        images = download_images(pid, imgs_src, state, force=force_images)
    if fmt in ("image_only", "image_gallery"):
        ocr_pages, _ = run_ocr(pid, images, state, force=force_images)
        tr = os.path.join(TR_DIR, pid + ".txt")
        if os.path.exists(tr):
            rules_text = open(tr, encoding="utf-8").read().strip()
            rules_source = "image transcription: tesseract OCR, checked against the downloaded image"
        else:
            rules_text = "\n\n".join("[page %d]\n%s" % (p["page"], p["text"]) for p in ocr_pages)
            rules_source = "raw tesseract OCR (not checked)"

    meta = parse_metadata(rules_text, post.get("title"), post.get("link_flair_text"))

    name = None
    if fmt in ("text_in_comment", "text_in_post", "image_only", "image_gallery") and rules_text:
        ls = [re.sub(r"[*_#>]", "", l).strip() for l in rules_text.splitlines()]
        ls = [l for l in ls if l]
        if ls:
            name = ls[0]
            if fmt == "text_in_post" and len(ls) > 1 and ls[0].lower().startswith("here"):
                name = ls[1]
            if fmt in ("image_only", "image_gallery"):
                name = re.sub(r"\s*[—-]\s*CR\s*\d+.*$", "", name)
                name = re.sub(r"^ITEM\s*-\s*", "", name, flags=re.I)
    if not name:
        t = post.get("title") or ""
        t = re.sub(r"^\{The Griffon's Saddlebag\}\s*", "", t)
        name = t.split(" | ")[0].strip()

    created = dt.datetime.fromtimestamp(post["created_utc"], dt.timezone.utc)
    return {
        "post_id": pid,
        "fullname": post.get("name") or ("t3_" + pid),
        "name": name,
        "title": post.get("title"),
        "creator": "u/" + str(op),
        "subreddit": "r/" + str(post.get("subreddit")),
        "flair": post.get("link_flair_text"),
        "posted_utc": created.isoformat().replace("+00:00", "Z"),
        "posted_pt": created.astimezone(PT).strftime("%Y-%m-%d %H:%M PT"),
        "score": post.get("score"),
        "num_comments": post.get("num_comments"),
        "content_format": fmt,
        "category": meta["category"],
        "type_line": meta["type_line"],
        "rarity": meta["rarity"],
        "cr": meta["cr"],
        "attunement": meta["attunement"],
        "rules_text": rules_text,
        "rules_source": rules_source,
        "post_body": selftext,
        "op_comments": op_comment_texts,
        "images": images,
        "ocr_pages": ocr_pages,
        "reddit_permalink": permalink,
        "post_url": post.get("url"),
        "outbound_links": links,
        "bot_pointers": bot_links,
        "indexed_utc": now_utc(),
    }


def render_md(records, meta):
    L = ["# Reddit Homebrew Offline Index (Prototype)", "",
         "Generated %s · %d entries · source: public Reddit post JSON snapshots" % (meta["generated_pt"], len(records)), "",
         "Formats: text_in_comment (rules in OP's comment), text_in_post (rules in the post body), image_only / image_gallery (rules only in the image or gallery; text transcribed by OCR and checked against the image).", "",
         "| # | Name | Format | Subreddit | Creator | Posted (PT) | Score | Type | Rarity / CR | Reddit |",
         "|---|---|---|---|---|---|---|---|---|---|"]
    for i, r in enumerate(records, 1):
        rc = r.get("rarity") or ""
        if r.get("cr"):
            rc = (rc + " " if rc else "") + "CR " + r["cr"]
        L.append("| %d | [%s](#%s) | %s | %s | %s | %s | %s | %s | %s | [link](%s) |" % (
            i, r["name"].replace("|", "/"), r["post_id"], r["content_format"], r["subreddit"], r["creator"], r["posted_pt"], r["score"],
            (r.get("category") or "").replace("|", "/"), rc.strip(), r["reddit_permalink"]))
    L.append("")
    for i, r in enumerate(records, 1):
        L += ['<a id="%s"></a>' % r["post_id"], "## %d. %s" % (i, r["name"]), "",
              "- Post title: %s" % r["title"],
              "- Creator: %s · %s · flair: %s" % (r["creator"], r["subreddit"], r.get("flair") or "—"),
              "- Posted: %s · score %s · post id %s" % (r["posted_pt"], r["score"], r["fullname"]),
              "- Format: %s · rules source: %s" % (r["content_format"], r.get("rules_source") or "—"),
              "- Type: %s · type line: %s · rarity: %s · CR: %s · attunement: %s" % (r.get("category") or "—", r.get("type_line") or "—", r.get("rarity") or "—", r.get("cr") or "—", r.get("attunement") or "—"),
              "- Reddit: %s" % r["reddit_permalink"], ""]
        if r.get("images"):
            L += ["Images (saved locally):", ""]
            for im in r["images"]:
                L.append("- page %d: %s%s" % (im["page"], im["reddit_url"], (" → " + im["local_path"]) if im.get("local_path") else " (download failed)"))
                if im.get("local_path"):
                    L.append("  ![](%s)" % im["local_path"])
            L.append("")
        L += ["Rules text:", "", "~~~~", r.get("rules_text") or "(none)", "~~~~", ""]
        if r.get("outbound_links"):
            L += ["Links in the post / OP comments:", ""]
            for l in r["outbound_links"]:
                L.append("- %s — %s (%s)" % (l["label"], l["url"], l["found_in"]))
        else:
            L.append("Links in the post / OP comments: none")
        L.append("")
    return "\n".join(L) + "\n"


HTML_TEMPLATE = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reddit Homebrew Offline Index (Prototype)</title>
<style>
:root{--bg:#0f1115;--card:#171a21;--card2:#1e222b;--fg:#e6e6e6;--mut:#9aa3b2;--acc:#7fb3ff;--line:#2a2f3a;--chip:#252b38}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{padding:16px;border-bottom:1px solid var(--line);position:sticky;top:0;background:rgba(15,17,21,.96);z-index:5}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mut);font-size:13px}
.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:10px}
input,select{width:100%;background:var(--card2);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:15px}
main{padding:12px;max-width:1100px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;margin:12px 0;padding:12px}
.card h2{font-size:17px;margin:0 0 6px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.chip{background:var(--chip);border-radius:999px;padding:2px 9px;font-size:12px;color:#cfd6e4}
.chip.fmt-text_in_comment,.chip.fmt-text_in_post{background:#1f3a2a;color:#b6f0c8}.chip.fmt-image_only,.chip.fmt-image_gallery{background:#3a2f1f;color:#f3d7a6}
a{color:var(--acc);word-break:break-all}
details{margin-top:8px}summary{cursor:pointer;color:var(--acc)}
pre{white-space:pre-wrap;word-wrap:break-word;background:#0b0d11;border:1px solid var(--line);border-radius:8px;padding:10px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace}
.imgs{display:flex;gap:8px;overflow-x:auto;padding:6px 0}.imgs a{flex:0 0 auto}.imgs img{height:220px;border-radius:8px;border:1px solid var(--line);background:#fff}
ul.links{padding-left:18px;margin:6px 0}ul.links li{margin:2px 0;font-size:14px}
.meta{color:var(--mut);font-size:13px}.count{color:var(--mut);font-size:13px;margin-top:6px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
.tablewrap{overflow-x:auto}
.controls button{background:var(--card2);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:14px;cursor:pointer}
.cmdbar{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap}
.cmdbar .cmdlabel{color:var(--mut);font-size:12px;white-space:nowrap}
.cmdbar code{flex:1 1 260px;min-width:0;background:#0b0d11;border:1px solid var(--line);border-radius:8px;padding:6px 9px;font:13px/1.4 ui-monospace,Menlo,Consolas,monospace;color:var(--fg);user-select:all;-webkit-user-select:all;overflow-x:auto;white-space:nowrap}
.cmdbar button{background:var(--card2);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer}
.cmdbar button:hover{border-color:var(--acc)}
</style></head><body>
<header>
<h1>Reddit Homebrew Offline Index (Prototype)</h1>
<div class="sub" id="gen"></div>
<div class="controls">
<input id="q" type="search" placeholder="Search name, rules text, creator, links..." autocomplete="off">
<select id="ffmt"><option value="">All formats</option><option value="text">Text on Reddit</option><option value="image">Image-only on Reddit</option></select>
<select id="fcreator"><option value="">All creators</option></select>
<select id="fsub"><option value="">All subreddits</option></select>
<select id="ftype"><option value="">All types</option></select>
<select id="frar"><option value="">All rarities / CR</option></select>
<button id="clearf" type="button" title="Clear all filters">Clear filters</button>
</div>
<div class="cmdbar" id="cmdbar">
<span class="cmdlabel">Command to pull new posts:</span>
<code id="cmdtext">python3 fetch_index.py --incremental</code>
<button id="cmdcopy" type="button">Copy</button>
</div>
<div class="count" id="count"></div>
</header>
<main>
<details class="card"><summary>Index table</summary><div class="tablewrap"><table id="tbl"></table></div></details>
<div id="list"></div>
</main>
<script id="data" type="application/json">__DATA__</script>
<script>
const DATA = JSON.parse(document.getElementById('data').textContent);
const recs = DATA.records;
const $ = id => document.getElementById(id);
const esc = s => String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isImage = f => f==='image_only'||f==='image_gallery';
function fmtLabel(f){return {'text_in_comment':'Text in OP comment','text_in_post':'Text in post body','image_only':'Image only','image_gallery':'Image gallery'}[f]||f}
function rarLabel(r){ if(r.category==='Monster' || (!r.rarity && r.cr)) return r.cr? 'CR '+r.cr : ''; return r.rarity|| (r.cr? 'CR '+r.cr : ''); }
function fill(sel, vals){ [...new Set(vals.filter(Boolean))].sort().forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v;sel.appendChild(o);}); }
fill($('fcreator'), recs.map(r=>r.creator));
fill($('fsub'), recs.map(r=>r.subreddit));
fill($('ftype'), recs.map(r=>r.category));
fill($('frar'), recs.map(rarLabel));
$('gen').textContent = 'Generated '+DATA.meta.generated_pt+' · '+recs.length+' entries · works offline';
function card(r,i){
  const imgs = (r.images||[]).filter(im=>im.local_path).map(im=>'<a href="'+esc(im.local_path)+'" target="_blank"><img loading="lazy" src="'+esc(im.local_path)+'" alt="page '+im.page+'"></a>').join('');
  const links = (r.outbound_links||[]).map(l=>'<li><a href="'+esc(l.url)+'" target="_blank" rel="noopener">'+esc(l.label)+'</a> <span class="meta">('+esc(l.found_in)+')</span></li>').join('');
  const imgLinks = (r.images||[]).map(im=>'<li>page '+im.page+': <a href="'+esc(im.reddit_url)+'" target="_blank">'+esc(im.reddit_url)+'</a>'+(im.local_path?' → <code>'+esc(im.local_path)+'</code>':'')+'</li>').join('');
  return '<article class="card" id="'+esc(r.post_id)+'">'
  + '<h2>'+i+'. '+esc(r.name)+'</h2>'
  + '<div class="chips"><span class="chip fmt-'+esc(r.content_format)+'">'+esc(fmtLabel(r.content_format))+'</span><span class="chip">'+esc(r.subreddit)+'</span><span class="chip">'+esc(r.creator)+'</span>'
  + (r.category?'<span class="chip">'+esc(r.category)+'</span>':'')+(r.rarity?'<span class="chip">'+esc(r.rarity)+'</span>':'')+(r.cr?'<span class="chip">CR '+esc(r.cr)+'</span>':'')+(r.attunement?'<span class="chip">'+esc(r.attunement)+'</span>':'')+'</div>'
  + '<div class="meta">'+esc(r.title)+'<br>Posted '+esc(r.posted_pt)+' · score '+esc(r.score)+' · <a href="'+esc(r.reddit_permalink)+'" target="_blank" rel="noopener">Reddit post</a>'+(r.rules_source?' · rules: '+esc(r.rules_source):'')+'</div>'
  + (imgs?'<div class="imgs">'+imgs+'</div>':'')
  + '<details '+(isImage(r.content_format)?'':'open')+'><summary>Full rules text</summary><pre>'+esc(r.rules_text||'(none)')+'</pre></details>'
  + (imgLinks?'<details><summary>Reddit image URLs ('+(r.images||[]).length+')</summary><ul class="links">'+imgLinks+'</ul></details>':'')
  + '<details><summary>Links in post / OP comments ('+(r.outbound_links||[]).length+')</summary>'+(links?'<ul class="links">'+links+'</ul>':'<div class="meta">none</div>')+'</details>'
  + '</article>';
}
function apply(){
  const q=$('q').value.trim().toLowerCase(), ff=$('ffmt').value, fc=$('fcreator').value, fs=$('fsub').value, ft=$('ftype').value, fr=$('frar').value;
  const terms = q.split(/\s+/).filter(Boolean);
  const out = recs.filter(r=>{
    if(ff==='text' && isImage(r.content_format)) return false;
    if(ff==='image' && !isImage(r.content_format)) return false;
    if(fc && r.creator!==fc) return false;
    if(fs && r.subreddit!==fs) return false;
    if(ft && r.category!==ft) return false;
    if(fr && rarLabel(r)!==fr) return false;
    if(terms.length){ const hay=[r.name,r.title,r.creator,r.subreddit,r.rules_text,r.post_body,r.category,r.rarity,(r.outbound_links||[]).map(l=>l.label+' '+l.url).join(' ')].join(' ').toLowerCase();
      if(!terms.every(t=>hay.includes(t))) return false; }
    return true;
  });
  $('list').innerHTML = out.map((r,i)=>card(r,i+1)).join('') || '<p class="meta">No matches.</p>';
  $('count').textContent = out.length+' of '+recs.length+' shown';
  $('tbl').innerHTML = '<tr><th>#</th><th>Name</th><th>Format</th><th>Subreddit</th><th>Creator</th><th>Posted</th><th>Score</th><th>Type</th><th>Rarity/CR</th><th>Reddit</th></tr>' +
    out.map((r,i)=>'<tr><td>'+(i+1)+'</td><td><a href="#'+esc(r.post_id)+'">'+esc(r.name)+'</a></td><td>'+esc(fmtLabel(r.content_format))+'</td><td>'+esc(r.subreddit)+'</td><td>'+esc(r.creator)+'</td><td>'+esc(r.posted_pt)+'</td><td>'+esc(r.score)+'</td><td>'+esc(r.category||'')+'</td><td>'+esc(rarLabel(r))+'</td><td><a href="'+esc(r.reddit_permalink)+'" target="_blank">link</a></td></tr>').join('');
}
['q','ffmt','fcreator','fsub','ftype','frar'].forEach(id=>{$(id).addEventListener('input',apply);$(id).addEventListener('change',apply);});
function updateCmd(){
  const fc=$('fcreator').value;
  $('cmdtext').textContent = 'python3 fetch_index.py --incremental' + (fc ? ' --creator ' + fc : '');
}
$('fcreator').addEventListener('change', updateCmd);
$('fcreator').addEventListener('input', updateCmd);
$('clearf').addEventListener('click', function(){
  ['q','ffmt','fcreator','fsub','ftype','frar'].forEach(id=>{$(id).value='';});
  updateCmd();
  apply();
});
function fallbackCopy(text){
  const ta=document.createElement('textarea');
  ta.value=text; ta.setAttribute('readonly',''); ta.style.position='fixed'; ta.style.opacity='0';
  document.body.appendChild(ta); ta.select();
  let ok=false; try{ ok=document.execCommand('copy'); }catch(e){ ok=false; }
  document.body.removeChild(ta);
  return ok;
}
let copyTimer=null;
$('cmdcopy').addEventListener('click', function(){
  const text=$('cmdtext').textContent;
  const done=(ok)=>{ const b=$('cmdcopy'); b.textContent = ok ? 'Copied' : 'Select and copy'; clearTimeout(copyTimer); copyTimer=setTimeout(()=>{b.textContent='Copy';}, 1500); };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(()=>done(true), ()=>done(fallbackCopy(text)));
  } else { done(fallbackCopy(text)); }
});
updateCmd();
apply();
</script></body></html>
"""


def render_all(index):
    records = sorted(index["records"], key=lambda r: r.get("posted_utc") or "", reverse=True)
    index["records"] = records
    with open(INDEX_MD, "w", encoding="utf-8") as f:
        f.write(render_md(records, index["meta"]))
    data = json.dumps({"meta": index["meta"], "records": records}, ensure_ascii=False).replace("</", "<\\/")
    with open(INDEX_HTML, "w", encoding="utf-8") as f:
        f.write(HTML_TEMPLATE.replace("__DATA__", data))


def probe():
    tests = [
        ("www .json listing", "https://www.reddit.com/r/TheGriffonsSaddlebag/new.json?limit=2", SCRIPT_UA),
        ("www .json listing (browser UA)", "https://www.reddit.com/r/TheGriffonsSaddlebag/new.json?limit=2", BROWSER_UA),
        ("api.reddit.com listing", "https://api.reddit.com/r/TheGriffonsSaddlebag/new?limit=2", SCRIPT_UA),
        ("subreddit .rss", "https://www.reddit.com/r/TheGriffonsSaddlebag/.rss", SCRIPT_UA),
        ("subreddit new/.rss", "https://www.reddit.com/r/TheGriffonsSaddlebag/new/.rss", BROWSER_UA),
        ("search.rss", "https://www.reddit.com/r/TheGriffonsSaddlebag/search.rss?q=attunement&restrict_sr=1", SCRIPT_UA),
        ("old.reddit html", "https://old.reddit.com/r/TheGriffonsSaddlebag/", BROWSER_UA),
        ("i.redd.it image (browser UA)", "https://i.redd.it/rbnj7su7u49i1.png", BROWSER_UA),
        ("i.redd.it image (script UA)", "https://i.redd.it/rbnj7su7u49i1.png", SCRIPT_UA),
    ]
    results = []
    for name, url, ua in tests:
        p = subprocess.run(["curl", "-s", "-m", "20", "-o", "/dev/null", "-A", ua, "-w", "%{http_code} %{content_type} %{redirect_url}", url],
                           capture_output=True, text=True)
        results.append({"endpoint": name, "url": url, "result": p.stdout.strip()})
        print("%-36s %s" % (name, p.stdout.strip()))
    save_json(os.path.join(BASE, "probe_results.json"), {"probed_utc": now_utc(), "results": results})
    return results


def norm_handle(h):
    h = (h or "").strip()
    low = h.lower()
    for pre in ("/u/", "u/", "/user/", "user/"):
        if low.startswith(pre):
            h = h[len(pre):]
            break
    return h.strip().lower()


def norm_creators(values):
    return {norm_handle(v) for v in (values or []) if norm_handle(v)}


def render_creator_view(index, creators):
    """Write a filtered copy of the index without touching index.json/md/html."""
    out_dir = os.path.join(BASE, "creator_views")
    os.makedirs(out_dir, exist_ok=True)
    records = [r for r in index["records"] if norm_handle(r.get("creator")) in creators]
    slug = "_".join(sorted(creators)) or "none"
    meta = dict(index.get("meta") or {})
    meta["generated_utc"] = now_utc()
    meta["generated_pt"] = dt.datetime.now(PT).strftime("%Y-%m-%d %H:%M PT")
    meta["record_count"] = len(records)
    meta["creator_filter"] = sorted(creators)
    view = {"meta": meta, "records": sorted(records, key=lambda r: r.get("posted_utc") or "", reverse=True)}
    save_json(os.path.join(out_dir, slug + ".json"), view)
    with open(os.path.join(out_dir, slug + ".md"), "w", encoding="utf-8") as f:
        f.write(render_md(view["records"], meta))
    data = json.dumps({"meta": meta, "records": view["records"]}, ensure_ascii=False).replace("</", "<\\/")
    with open(os.path.join(out_dir, slug + ".html"), "w", encoding="utf-8") as f:
        f.write(HTML_TEMPLATE.replace("__DATA__", data))
    print("creator view: %d of %d records -> creator_views/%s.{json,md,html} (main index unchanged)" % (len(records), len(index["records"]), slug))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--incremental", action="store_true", help="add only posts not already indexed (default)")
    ap.add_argument("--full", action="store_true", help="rebuild all records from raw snapshots")
    ap.add_argument("--refresh-id", action="append", default=[], help="re-extract one post id (repeatable)")
    ap.add_argument("--probe", action="store_true", help="test Reddit endpoints and exit")
    ap.add_argument("--render-only", action="store_true", help="regenerate index.md/index.html from index.json")
    ap.add_argument("--include-unlisted", action="store_true", help="also index raw posts not listed in sources.json include_ids")
    ap.add_argument("--creator", action="append", default=[], metavar="HANDLE",
                    help="only add/refresh posts by this creator (repeatable; case-insensitive; u/ prefix optional). "
                         "Other creators' existing records are kept. With --render-only, write a creator-filtered view to creator_views/ instead.")
    args = ap.parse_args()

    if args.probe:
        probe()
        return

    state = load_json(STATE, {"seen_ids": [], "sources": {}, "images": {}, "ocr": {}, "runs": []})
    index = load_json(INDEX_JSON, {"meta": {}, "records": []})

    creators = norm_creators(args.creator)

    if args.render_only and creators:
        render_creator_view(index, creators)
        return

    if args.render_only:
        index["meta"]["generated_utc"] = now_utc()
        index["meta"]["generated_pt"] = dt.datetime.now(PT).strftime("%Y-%m-%d %H:%M PT")
        render_all(index)
        save_json(INDEX_JSON, index)
        print("rendered index.md and index.html")
        return

    cfg = load_json(CONFIG, {})
    refresh = {x.replace("t3_", "") for x in args.refresh_id}
    existing = {r["post_id"]: r for r in index["records"]}
    seen = set(state.get("seen_ids", [])) | set(existing)
    include = set(cfg.get("include_ids") or [])

    raw = {}
    for post, comments, path in iter_raw_posts():
        raw[post["id"]] = (post, comments, path)

    added, skipped, refreshed, ignored, missing, other_creator = [], [], [], [], [], []
    for pid in sorted(raw):
        post, comments, path = raw[pid]
        if creators and norm_handle(post.get("author")) not in creators:
            other_creator.append(pid)
            continue
        if include and pid not in include and not args.include_unlisted and pid not in refresh:
            ignored.append(pid)
            continue
        if pid in existing and not (args.full or pid in refresh):
            skipped.append(pid)
            continue
        if pid in seen and not (args.full or pid in refresh) and pid not in existing:
            skipped.append(pid)
            continue
        rec = build_record(post, comments, cfg, state, force_images=(pid in refresh))
        if pid in existing:
            refreshed.append(pid)
        else:
            added.append(pid)
        existing[pid] = rec
        seen.add(pid)
    for pid in refresh:
        if pid not in raw:
            missing.append(pid)

    src = state.setdefault("sources", {})
    for pid, rec in existing.items():
        key = rec["subreddit"] + "/new"
        s = src.setdefault(key, {})
        if rec["posted_utc"] > s.get("last_seen_posted_utc", ""):
            s["last_seen_id"] = rec["post_id"]
            s["last_seen_fullname"] = rec["fullname"]
            s["last_seen_posted_utc"] = rec["posted_utc"]
    run_utc = now_utc()
    for s in src.values():
        s["last_run_utc"] = run_utc

    records = list(existing.values())
    counts = {}
    for r in records:
        counts.setdefault(r["subreddit"], {}).setdefault(r["content_format"], 0)
        counts[r["subreddit"]][r["content_format"]] += 1
    mode = "full" if args.full else ("refresh" if refresh else "incremental")
    if creators:
        mode += "+creator:" + ",".join(sorted(creators))
    index = {"meta": {
        "title": "Reddit Homebrew Offline Index (Prototype)",
        "generated_utc": run_utc,
        "generated_pt": dt.datetime.now(PT).strftime("%Y-%m-%d %H:%M PT"),
        "record_count": len(records),
        "counts_by_subreddit_and_format": counts,
        "mode": mode,
    }, "records": records}
    render_all(index)
    save_json(INDEX_JSON, index)

    state["seen_ids"] = sorted(seen)
    state["last_run_utc"] = run_utc
    state.setdefault("runs", []).append({"run_utc": run_utc, "mode": mode, "added": added,
                                         "skipped_already_indexed": skipped, "refreshed": refreshed,
                                         "ignored_not_in_include_ids": ignored, "refresh_missing_raw": missing,
                                         "skipped_other_creator": other_creator, "creator_filter": sorted(creators)})
    state["runs"] = state["runs"][-50:]
    save_json(STATE, state)

    print("mode=%s added=%d skipped_already_indexed=%d refreshed=%d ignored_not_in_include_ids=%d total_records=%d" % (
        mode, len(added), len(skipped), len(refreshed), len(ignored), len(records)))
    if creators:
        matched = sorted(pid for pid, rec in existing.items() if norm_handle(rec.get("creator")) in creators)
        print("  creator filter:", ", ".join("u/" + c for c in sorted(creators)), "| indexed records by these creators:", len(matched),
              "(" + ", ".join(matched) + ")" if matched else "")
        print("  raw posts skipped (other creator):", len(other_creator))
    if added: print("  added:", ", ".join(added))
    if refreshed: print("  refreshed:", ", ".join(refreshed))
    if missing: print("  refresh ids with no raw snapshot:", ", ".join(missing))
    dup = len(records) - len({r["post_id"] for r in records})
    print("  duplicate post_ids in index: %d" % dup)


if __name__ == "__main__":
    main()
