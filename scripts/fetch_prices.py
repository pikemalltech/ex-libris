#!/usr/bin/env python3
"""Refresh ebook prices for the Want to buy shelf.

    GOOGLE_BOOKS_KEY=... python3 scripts/fetch_prices.py

Reads books.json, looks up each book that is not owned and marked to-read in the
Google Books API (Google Play prices, US store), and writes prices.json. Run daily by
.github/workflows/prices.yml. Amazon offers no API this site can use for Kindle prices,
so the Google Play price stands in; the page labels it as such.

A lookup that fails keeps the book's previous entry, so a bad day never blanks the
shelf. Books that leave the shelf drop out. `low` is the lowest price seen since
tracking began, with the date it was seen.
"""
import datetime, json, os, re, subprocess, sys, time, unicodedata, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
KEY = os.environ.get('GOOGLE_BOOKS_KEY', '')
API = 'https://www.googleapis.com/books/v1/volumes'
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

def on_wishlist(b):
    st = b.get('status')
    if st == 'wishlist':
        return True
    return b.get('owned') is False and st == 'to-read'

def lookup(b):
    """Best Google Play ebook offer for this book, or None if none matches."""
    q = f'intitle:"{b["title"]}"'
    if surname(b.get('author')):
        q += f' inauthor:{surname(b["author"])}'
    params = {'q': q, 'filter': 'paid-ebooks', 'country': 'US', 'maxResults': 10,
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
                 'link': sale.get('buyLink') or info.get('canonicalVolumeLink', '')}
        # Several editions can match; the cheapest is the deal worth showing.
        if best is None or offer['price'] < best['price']:
            best = offer
    return best

def main():
    books = json.load(open(os.path.join(ROOT, 'books.json'), encoding='utf-8'))
    books = books.get('books', books)
    path = os.path.join(ROOT, 'prices.json')
    old = json.load(open(path)) if os.path.exists(path) else {}
    prev = old.get('books', {})
    want = [b for b in books if on_wishlist(b)]
    if DEBUG:
        want = want[:DEBUG]
        for b in want[:3]:
            t, a = b['title'], surname(b.get('author'))
            for label, extra in [('no filter', {'q': f'intitle:"{t}" inauthor:{a}'}),
                                 ('filter=ebooks', {'q': f'intitle:"{t}" inauthor:{a}', 'filter': 'ebooks'}),
                                 ('plain+paid', {'q': f'{t} {a}', 'filter': 'paid-ebooks'}),
                                 ('plain, no country', {'q': f'{t} {a}', 'nocountry': 1})]:
                prm = {'maxResults': 5, 'country': 'US', 'key': KEY, **extra}
                if prm.pop('nocountry', None): prm.pop('country')
                try: d = get(prm)
                except RuntimeError as e: print(label, 'ERR', e); continue
                print(f'-- {t} [{label}] total={d.get("totalItems")}')
                for v in d.get('items', []):
                    i, sl = v.get('volumeInfo', {}), v.get('saleInfo', {})
                    print('     ', i.get('title'), '|', i.get('authors'), '|', sl.get('country'), sl.get('saleability'), sl.get('isEbook'), sl.get('retailPrice'), sl.get('listPrice'))
    if not KEY:
        # Google refuses keyless requests (daily quota of zero), so don't touch prices.json.
        print('GOOGLE_BOOKS_KEY is not set; skipping. Add it as a repository secret.')
        return

    out, found, missing, failed = {}, 0, 0, 0
    for i, b in enumerate(want, 1):
        bid = b['id']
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
        time.sleep(0.25)
        if not offer:
            missing += 1
            continue
        found += 1
        lo = prev.get(bid, {}).get('low')
        if not lo or offer['price'] < lo['price']:
            lo = {'price': offer['price'], 'date': TODAY}
        offer['off'] = round(100 * (1 - offer['price'] / offer['list'])) if offer['list'] > offer['price'] else 0
        offer['low'] = lo
        offer['seen'] = TODAY
        out[bid] = offer
        if i % 50 == 0:
            print(f'  {i}/{len(want)}  priced {found}')

    if DEBUG:
        return
    payload = {'checked': TODAY, 'source': 'Google Play Books (US store)', 'books': out}
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False, indent=0, sort_keys=True)
        f.write('\n')
    print(f'wishlist {len(want)} | priced {found} | no ebook offer {missing} | failed {failed}')

if __name__ == '__main__':
    main()
