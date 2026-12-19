"""One-shot Trafilatura worker. stdin and stdout carry a single UTF-8 document."""
import json
import resource
import sys
from html import escape


def offline(event, args):
    if event.startswith(("socket.", "subprocess.", "os.system", "os.exec", "os.fork", "os.posix_spawn")):
        raise PermissionError("No network or child processes for article extraction")


def render(doc):
    # No page-supplied markup, URLs, selectors or file names reach the parser.
    out = ["<html><head><title>", escape(doc["title"]), "</title>"]
    for key, attr in (("author", 'name="author"'), ("date", 'property="article:published_time"')):
        if doc[key]:
            out.append(f'<meta {attr} content="{escape(doc[key])}">')
    out.append("</head><body><article>")
    for tag, value in doc["blocks"]:
        if tag == "table":
            out.append("<table>")
            for row in value:
                out.append("<tr>")
                out.extend("<td>" + escape(cell) + "</td>" for cell in row)
                out.append("</tr>")
            out.append("</table>")
        elif tag in ("h1", "h2", "h3", "pre", "p", "blockquote"):
            out.append(f"<{tag}>{escape(value)}</{tag}>")
    out.append("</article></body></html>")
    return "".join(out)


def main():
    resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    sys.addaudithook(offline)
    try:
        import trafilatura
    except ImportError:
        return 3
    doc = json.loads(sys.stdin.buffer.read(524288))
    article = trafilatura.extract(
        render(doc), with_metadata=True, output_format="json",
        include_comments=False, include_tables=True, deduplicate=False,
    )
    if not article:
        return 4
    result = json.loads(article)
    text = (result.get("text") or "").strip()
    if not text:
        return 4
    # Date detection can pick an unrelated date from prose. Only expose explicit metadata.
    data = {
        "title": (result.get("title") or doc["title"])[:240],
        "author": (doc["author"] or result.get("author") or "")[:160],
        "date": (result.get("date") or doc["date"])[:64] if doc["date"] else "",
        "text": text[:20001],
    }
    sys.stdout.buffer.write(json.dumps(data, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
