"""Site theme: one type system, one pill shape, one palette on every page.

The storefront's look had grown in layers: six font families (Fraunces,
Cormorant, Lora, Inter, Montserrat, Cinzel), labels set at 8-10px in tracked
capitals, and about 150 pages that were dark-only while the homepage and product
pages default to light. site_theme.css is the final layer that settles all of
that. It is loaded last in <head> on every page outside /admin/, so it wins
without anyone having to rewrite the per-page styles underneath it.

Two ways in:
  * generate_site.py calls apply_to_tree() as its last pass;
  * `python3 site_theme.py` applies it to the pages already in public/, for a
    theme change that should not wait on (or risk) a full rebuild.

The same fenced block also loads public/js/site-feedback.js, the 5-star
"how was the website / how was ordering" card, and public/js/festive-sale.js,
the sale bar and timers, because they have to reach exactly the same set of
pages.

Everything this writes into a page sits inside an IAC-THEME fence and is
stripped before it is written again, so re-running is always safe.
"""
import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).parent
CSS_SOURCE = ROOT / "site_theme.css"
SKIP_DIRS = {"admin"}

FONTS_URL = (
    "https://fonts.googleapis.com/css2?"
    "family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500"
    "&family=Jost:wght@400;500;600"
    "&family=Tiro+Devanagari+Hindi"
    "&family=Hind:wght@400;500;600"
    "&display=swap"
)

# The Worker's 30-day last-good book pages and the service worker's cached pages
# still link the stylesheet they were saved with. Deleting it would leave them
# unstyled, so the outgoing one stays until those copies have aged out.
_PREVIOUS_CSS = {"theme-886fa54b.css", "theme-4a50a872.css"}

_OPEN, _CLOSE = "<!--IAC-THEME-->", "<!--/IAC-THEME-->"
_fence_re = re.compile(re.escape(_OPEN) + r".*?" + re.escape(_CLOSE) + r"\n?", re.S)
_html_tag_re = re.compile(r"<html\b[^>]*>", re.I)

# The homepage's "Just Added" and "Reader Bestsellers" shelves come first, above
# the banners. public/js/homepage-merchandising.js fills them. The empty shell is
# baked in so the shelves hold their place and the page does not jump when it runs.
_SHELVES_OPEN, _SHELVES_CLOSE = "<!--IAC-SHELVES-->", "<!--/IAC-SHELVES-->"
_shelves_re = re.compile(re.escape(_SHELVES_OPEN) + r".*?" + re.escape(_SHELVES_CLOSE) + r"\n?", re.S)
_HOME_ANCHOR = '<div class="promo-carousel" id="promoCarousel">'
_HOME_SHELVES = (
    _SHELVES_OPEN
    + '<section id="live-home-merchandising" class="home-merchandising">'
    + '<div class="home-merch-block"><div class="home-merch-heading"><div>'
    + '<div class="section-label">Fresh on Ink &amp; Chai</div>'
    + '<h2 class="section-title">Just <em>Added</em></h2></div>'
    + '<a href="/new-arrivals/" class="btn-ghost">View all</a></div>'
    + '<div class="home-merch-grid" id="home-new-arrivals"></div></div>'
    # Paytm cashback through Cashfree (owner, 2 Jan 2027); empty when there is no offer.
    + '<div id="payOffer" data-at="home"></div><script src="/js/pay-offer.js?v=1" defer></script>'
    + '<div class="home-merch-block"><div class="home-merch-heading"><div>'
    + '<div class="section-label">Based on actual orders this month</div>'
    + '<h2 class="section-title">Reader <em>Bestsellers</em></h2></div></div>'
    + '<div class="home-merch-grid" id="home-bestsellers"></div></div>'
    + '</section>'
    + _SHELVES_CLOSE
    + "\n"
)

# "Free delivery on prepaid orders above ₹200" across the top of every shop page
# (owner, 21 Dec 2026). It wears the product page's .promo class, which the theme styles
# as a flat bar; product pages already have theirs (worker/index.js PROMO_HTML).
# currency.js marks <html> iac-abroad for visitors outside India, who pay delivery
# by weight, and the bar and the card lines (book-card) then hide.
_STRIP_OPEN, _STRIP_CLOSE = "<!--IAC-SHIP-STRIP-->", "<!--/IAC-SHIP-STRIP-->"
_strip_re = re.compile(re.escape(_STRIP_OPEN) + r".*?" + re.escape(_STRIP_CLOSE) + r"\n?", re.S)
_body_tag_re = re.compile(r"<body\b[^>]*>\n?", re.I)
_STRIP_SKIP = {"product", "ebooks", "refund-upi", "order-help", "samples", "offline"}
_SHIP_STRIP = (
    _STRIP_OPEN
    + "<style>html.iac-abroad :is(.iac-ship-strip,.iac-free){display:none!important}"
    + "@media(max-width:640px){.iac-ship-strip .w{display:none}}</style>"
    + '<div class="promo iac-ship-strip" role="note"><strong>🚚 Free delivery</strong> on prepaid orders above ₹200'
    + '<span class="w"> in India · UPI, cards &amp; net banking</span></div>'
    + _STRIP_CLOSE
    + "\n"
)

# Pages that carry the light/dark switch have this in their bootstrap script.
# Pages without it were dark-only; they now follow the site default, light.
_THEME_SWITCH_MARK = "iac_theme"

# The nav buttons carried emoji as icons; the stylesheet draws real ones.
_LABEL_FIXES = (
    ('>📦 My Orders</button>', '>My Orders</button>'),
    ('<button class="btn-nav" onclick="window.IAC ? IAC.openMyOrders() : null"',
     '<button class="btn-nav orders-nav-btn" onclick="window.IAC ? IAC.openMyOrders() : null"'),
    ('>👤 Sign In</button>', '>Sign In</button>'),
    ("btn.textContent = '👤 ' + ", "btn.textContent = "),
    # Phone browser toolbar, matched to the header bar.
    ('<meta name="theme-color" content="#0d0b08"', '<meta name="theme-color" content="#12100d"'),
    ('<meta name="theme-color" content="#faf7f2"', '<meta name="theme-color" content="#f6f1e8"'),
)


def write_css(public_dir: Path) -> str:
    """Write the content-hashed stylesheet, sweep old hashes, return its URL."""
    css = CSS_SOURCE.read_text(encoding="utf-8")
    name = f"theme-{hashlib.md5(css.encode()).hexdigest()[:8]}.css"
    css_dir = public_dir / "css"
    css_dir.mkdir(parents=True, exist_ok=True)
    for old in css_dir.glob("theme-*.css"):
        if old.name != name and old.name not in _PREVIOUS_CSS:
            old.unlink(missing_ok=True)
    (css_dir / name).write_text(css, encoding="utf-8")
    return f"/css/{name}"


def theme_tag(href: str) -> str:
    return (
        _OPEN
        + '<link rel="preconnect" href="https://fonts.googleapis.com"/>'
        + '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>'
        + f'<link rel="stylesheet" href="{FONTS_URL}"/>'
        + f'<link rel="stylesheet" href="{href}"/>'
        + '<script src="/js/site-feedback.js" defer></script><script src="/js/ad-click.js" defer></script>'
        # Dussehra & Diwali Sale bar, hero and timers; inert outside 20 Oct–10 Nov 2026.
        + '<script src="/js/festive-sale.js" defer></script>'
        # ₹ amounts in the visitor's own currency outside India (by IP address).
        + '<script src="/js/currency.js?v=1" defer></script>'
        + _CLOSE
    )


def apply(html: str, tag: str, strip: bool = False) -> str:
    """Return html with the theme applied. Idempotent."""
    if "</head>" not in html:
        return html
    html = _fence_re.sub("", html)
    html = _shelves_re.sub("", html)
    html = _strip_re.sub("", html)
    if strip and '<div class="promo">' not in html:
        m = _body_tag_re.search(html, html.find("</head>"))
        if m:
            html = html[:m.end()] + _SHIP_STRIP + html[m.end():]
    if _HOME_ANCHOR in html:
        html = html.replace(_HOME_ANCHOR, _HOME_SHELVES + _HOME_ANCHOR, 1)
    for old, new in _LABEL_FIXES:
        html = html.replace(old, new)
    if _THEME_SWITCH_MARK not in html:
        m = _html_tag_re.search(html)
        if m and "iac-light" not in m.group(0):
            tag_open = m.group(0)
            if re.search(r'\bclass="', tag_open):
                new_open = re.sub(r'\bclass="', 'class="iac-light ', tag_open, count=1)
            else:
                new_open = tag_open[:-1].rstrip() + ' class="iac-light">'
            html = html[:m.start()] + new_open + html[m.end():]
    # Last thing in <head>, so it is the final word over every inline <style>.
    idx = html.find("</head>")
    return html[:idx] + tag + "\n" + html[idx:]


def apply_to_tree(public_dir: Path) -> int:
    tag = theme_tag(write_css(public_dir))
    changed = 0
    for page in sorted(public_dir.rglob("*.html")):
        parts = page.relative_to(public_dir).parts
        if SKIP_DIRS.intersection(parts):
            continue
        before = page.read_text(encoding="utf-8")
        after = apply(before, tag, strip=not _STRIP_SKIP.intersection(parts))
        if after != before:
            page.write_text(after, encoding="utf-8")
            changed += 1
    return changed


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "public"
    print(f"Site theme applied to {apply_to_tree(target)} pages")
