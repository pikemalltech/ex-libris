#!/usr/bin/env python3
"""Refresh ebook prices for the Want to buy shelf.

    GOOGLE_BOOKS_KEY=... python3 scripts/fetch_prices.py

Reads books.json, looks up each book that is not owned and marked to-read in the
Apple Books store (iTunes Search API, US, no key needed) and writes prices.json. Books
Apple doesn't sell fall back to Google Play when GOOGLE_BOOKS_KEY is set. Run daily by
.github/workflows/prices.yml. Amazon offers no API this site can use for Kindle prices;
big publishers usually set one ebook price everywhere, so Apple's stands in.

Apple reports only the current price, so the discount is measured against the highest
price we have seen for that book in that store (`high`). Google reports a list price,
which counts toward `high` too. `low` is the lowest price seen, with its date.
History restarts when a book's store changes.

A lookup that fails keeps the book's previous entry, so a bad day never blanks the
shelf. Books that leave the shelf drop out.
"""
import datetime, json, os, re, subprocess, sys, time, unicodedata, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
KEY = os.environ.get('GOOGLE_BOOKS_KEY', '')
API = 'https://www.googleapis.com/books/v1/volumes'
APPLE = 'https://itunes.apple.com/search'
APPLE_GAP = 3.2   # Apple allows roughly 20 searches a minute
TODAY = datetime.date.today().isoformat()
DEBUG = int(os.environ.get('DEBUG_N', '0'))

def norm(s):
    s = unicodedata.normalize('NFKD', str(s)).encode('ascii', 'ignore').decode().lower()
    s = re.split(r'[:(]', s)[0]
    s = re.sub(r'^(the|a|an) ', '', s.strip())
    return re.sub(r'[^a-z0-9]', '', s)

def surname(a):
    a = unicodedata.normalize('NFKD', a or '').encode('ascii', 'ignore').decode().lower()
    a = re.split(r' and |,|&', a)[0].split()
    while len(a) > 1 and re.sub(r'[^a-z]', '', a[-1]) in ('pere', 'fils', 'jr', 'sr', 'ii', 'iii', 'phd'):
        a = a[:-1]
    return re.sub(r'[^a-z]', '', a[-1]) if a else ''

def get(params):
    """curl rather than urllib: some Pythons here ship without CA certificates."""
    url = API + '?' + urllib.parse.urlencode(params)
    for attempt in range(3):
        out = subprocess.run(['curl', '-s', '--max-time', '20', url],
                             capture_output=True, text=True).stdout
        try:
            d = json.loads(out)
        except ValueError:
            d = {'error': {'code': 0, 'message': 'bad response'}}
        if 'error' not in d:
            return d
        code = d['error'].get('code')
        if code in (429, 500, 503) and attempt < 2:
            time.sleep(5 * (attempt + 1))
            continue
        raise RuntimeError(f"{code}: {d['error'].get('message', '')[:120]}")

def apple_get(term):
    url = APPLE + '?' + urllib.parse.urlencode(
        {'term': term, 'media': 'ebook', 'entity': 'ebook', 'country': 'US', 'limit': 15})
    for attempt in range(4):
        r = subprocess.run(['curl', '-s', '--max-time', '20', '-w', '\n%{http_code}', url],
                           capture_output=True, text=True).stdout
        body, _, code = r.rpartition('\n')
        if code == '200':
            try:
                return json.loads(body).get('results', [])
            except ValueError:
                pass
        if attempt < 3:
            time.sleep(30 * (attempt + 1))   # 403/429 mean slow down
    raise RuntimeError(f'Apple {code}')

def apple_lookup(b):
    """Cheapest matching Apple Books ebook, or None."""
    want_t, want_a = norm(b['title']), surname(b.get('author'))
    items = apple_get(' '.join(x for x in (b['title'], b.get('author', '')) if x))
    if DEBUG:
        print(f'\n## {b["title"]} / {b.get("author")}  apple results={len(items)}')
        for r in items:
            print('   ', r.get('trackName'), '|', r.get('artistName'), '|', r.get('price'), r.get('currency'))
    best = None
    for r in items:
        if r.get('currency') != 'USD' or r.get('price') is None:
            continue
        if norm(r.get('trackName', '')) != want_t:
            continue
        if want_a and want_a not in norm(r.get('artistName', '')):
            continue
        offer = {'price': round(float(r['price']), 2), 'list': None,
                 'link': (r.get('trackViewUrl') or '').split('?')[0], 'store': 'Apple Books'}
        if best is None or offer['price'] < best['price']:
            best = offer
    return best

def on_wishlist(b):
    st = b.get('status')
    if st == 'wishlist':
        return True
    return b.get('owned') is False and st == 'to-read'

def google_lookup(b):
    """Best Google Play ebook offer for this book, or None if none matches."""
    # Fielded searches (intitle:"…" inauthor:…) return nothing for most books, so search
    # plainly and match the results ourselves.
    q = ' '.join(x for x in (b['title'], b.get('author', '')) if x)
    params = {'q': q, 'filter': 'paid-ebooks', 'country': 'US', 'maxResults': 20,
              'printType': 'books'}
    if KEY:
        params['key'] = KEY
    want_t, want_a = norm(b['title']), surname(b.get('author'))
    best = None
    items = get(params).get('items', [])
    if DEBUG:
        print(f'\n## {b["title"]} / {b.get("author")}  q={q}  results={len(items)}')
        for v in items:
            info, sale = v.get('volumeInfo', {}), v.get('saleInfo', {})
            print('   ', info.get('title'), '|', info.get('authors'), '|', sale.get('country'),
                  sale.get('saleability'), sale.get('isEbook'), sale.get('retailPrice'), sale.get('listPrice'))
    for v in items:
        info, sale = v.get('volumeInfo', {}), v.get('saleInfo', {})
        if sale.get('saleability') != 'FOR_SALE' or not sale.get('isEbook'):
            continue
        if norm(info.get('title', '')) != want_t:
            continue
        if want_a and want_a not in {surname(x) for x in info.get('authors', [])}:
            continue
        r, l = sale.get('retailPrice', {}), sale.get('listPrice', {})
        if r.get('currencyCode') != 'USD' or r.get('amount') is None:
            continue
        offer = {'price': round(r['amount'], 2),
                 'list': round(l.get('amount', r['amount']), 2),
                 'link': sale.get('buyLink') or info.get('canonicalVolumeLink', ''),
                 'store': 'Google Play'}
        # Several editions can match; the cheapest is the deal worth showing.
        if best is None or offer['price'] < best['price']:
            best = offer
    return best

def lookup(b):
    """Apple first; Google Play for books Apple doesn't sell (only with a key)."""
    offer = apple_lookup(b)
    if offer or not KEY:
        return offer
    try:
        return google_lookup(b)
    except RuntimeError:
        return None   # Google trouble shouldn't cost us the book's Apple result

def main():
    books = json.load(open(os.path.join(ROOT, 'books.json'), encoding='utf-8'))
    books = books.get('books', books)
    path = os.path.join(ROOT, 'prices.json')
    old = json.load(open(path)) if os.path.exists(path) else {}
    prev = old.get('books', {})
    want = [b for b in books if on_wishlist(b)]
    if DEBUG:
        want = want[:DEBUG]

    out, found, missing, failed = {}, 0, 0, 0
    stores = {}
    for i, b in enumerate(want, 1):
        bid = b['id']
        t0 = time.time()
        try:
            offer = lookup(b)
        except RuntimeError as e:
            failed += 1
            if bid in prev:
                out[bid] = prev[bid]
            if failed == 1:
                print(f'  lookup failed ({e}); keeping previous entries')
            if failed >= 25 and found == 0:
                sys.exit(f'giving up: {failed} failures and no successes ({e})')
            continue
        finally:
            time.sleep(max(0, APPLE_GAP - (time.time() - t0)))
        if not offer:
            missing += 1
            continue
        found += 1
        stores[offer['store']] = stores.get(offer['store'], 0) + 1
        p = prev.get(bid, {})
        if p.get('store', 'Google Play') != offer['store']:
            p = {}   # different store, different price history
        high = max(x for x in (offer['price'], offer['list'] or 0, p.get('high') or 0, p.get('list') or 0))
        lo = p.get('low')
        if not lo or offer['price'] < lo['price']:
            lo = {'price': offer['price'], 'date': TODAY}
        offer['high'] = high
        offer['list'] = high
        offer['off'] = round(100 * (1 - offer['price'] / high)) if high > offer['price'] else 0
        offer['low'] = lo
        offer['seen'] = TODAY
        out[bid] = offer
        if i % 50 == 0:
            print(f'  {i}/{len(want)}  priced {found}')

    if DEBUG:
        return
    payload = {'checked': TODAY, 'source': 'Apple Books, then Google Play (US stores)', 'books': out}
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False, indent=0, sort_keys=True)
        f.write('\n')
    print(f'wishlist {len(want)} | priced {found} {stores} | no ebook offer {missing} | failed {failed}')

if __name__ == '__main__':
    main()
