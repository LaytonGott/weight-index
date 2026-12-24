# Rebuild a shared torrent's description from the original files without storing them.
# Runs on a computer the operator rents or borrows. It needs only Python and no credentials.
#
#   python remote_check.py '<output of pnpm swarm job>'
#
# It is not told which answer we expect. It prints what it computed on one line that starts
# with RESULT, and `pnpm swarm checked` compares that with the database and the torrent.
import hashlib, http.client, json, multiprocessing, os, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ProcessPoolExecutor, FIRST_COMPLETED, wait

BLOCK = 16384
DONE = None

def sha256(data): return hashlib.sha256(data).digest()

def tree(row, width, empty):
    """Merkle root of a row of hashes, filled up to width with the given empty hash."""
    while width > 1:
        if len(row) % 2: row = row + [empty]
        row = [sha256(row[i] + row[i + 1]) for i in range(0, len(row), 2)]
        empty = sha256(empty + empty)
        width //= 2
    return row[0]

def power(n): return 1 << (n - 1).bit_length()

def stream(url, size):
    """Yield the file's bytes in order. After a dropped connection, go on from the same byte."""
    at, failures = 0, 0
    while at < size:
        try:
            headers = {'User-Agent': 'generic-client', 'Accept-Encoding': 'identity'}
            if at: headers['Range'] = 'bytes=%d-' % at
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as reply:
                if not reply.url.startswith('https://'): raise RuntimeError('Not a secure link')
                if at and (reply.status != 206 or not reply.headers.get('Content-Range', '').startswith('bytes %d-' % at)):
                    raise OSError('Server did not resume')
                while data := reply.read(1 << 20):
                    at += len(data)
                    if at > size: raise RuntimeError('File is longer than recorded')
                    failures = 0
                    yield data
            if at < size: raise OSError('Connection closed early')
        except (OSError, http.client.HTTPException) as error:
            if isinstance(error, urllib.error.HTTPError) and error.code in (401, 403, 404): raise RuntimeError('Hugging Face said %d' % error.code)
            failures += 1
            if failures > 20: raise RuntimeError('Gave up after 20 tries: %s' % error)
            time.sleep(min(60, 2 ** failures))

def one_file(repo, commit, piece, file, last):
    """Hash one file every way we need, holding at most one torrent piece in memory."""
    path, size = file['path'], file['size']
    whole, v1, roots, held, filled = hashlib.sha256(), [], [], bytearray(piece), 0
    def close():
        data = memoryview(held)[:filled]
        leaves = [sha256(data[i:i + BLOCK]) for i in range(0, filled, BLOCK)]
        roots.append(tree(leaves, power(len(leaves)) if size <= piece else piece // BLOCK, bytes(32)))
        first = hashlib.sha1(data)
        if filled < piece and not last: first.update(bytes(piece - filled))
        v1.append(first.digest())
    url = 'https://huggingface.co/%s/resolve/%s/%s' % (repo, commit, urllib.parse.quote(path))
    for data in stream(url, size):
        whole.update(data)
        view = memoryview(data)
        while view:
            take = min(len(view), piece - filled)
            held[filled:filled + take] = view[:take]
            filled += take
            view = view[take:]
            if filled == piece: close(); filled = 0
        with DONE.get_lock(): DONE.value += len(data)
    if filled: close()
    empty = tree([bytes(32)], piece // BLOCK, bytes(32))
    root = (roots[0] if size <= piece else tree(roots, power(len(roots)), empty)) if size else None
    return path, whole.hexdigest(), root, b''.join(v1)

def bencode(value):
    if isinstance(value, int): return b'i%de' % value
    if isinstance(value, str): value = value.encode()
    if isinstance(value, bytes): return b'%d:' % len(value) + value
    if isinstance(value, list): return b'l' + b''.join(map(bencode, value)) + b'e'
    return b'd' + b''.join(bencode(k) + bencode(v) for k, v in sorted((k.encode(), v) for k, v in value.items())) + b'e'

def torrent(job, files, roots, pieces):
    """The torrent description, in the OpenFace 1.0 layout."""
    folders, listed, filled = {}, [], [f['path'] for f in files if f['size']]
    for file in files:
        path, size, spot = file['path'], file['size'], folders
        for part in path.split('/'): spot = spot.setdefault(part, {})
        spot[''] = {'length': size, **({'pieces root': roots[path]} if size else {})}
        listed.append({'length': size, 'path': path.split('/')})
        gap = -size % job['piece']
        if gap and path != filled[-1]: listed.append({'attr': 'p', 'length': gap, 'path': ['.pad', str(gap)]})
    return bencode({'file tree': folders, 'files': listed, 'meta version': 2,
        'name': job['repo'].replace('/', '--') + '@' + job['commit'][:12], 'piece length': job['piece'],
        'pieces': b''.join(pieces[f['path']] for f in files)})

def share(counter):
    global DONE
    DONE = counter

def check(job):
    if job['piece'] not in [1 << n for n in range(20, 27)]: raise ValueError('Unsupported piece size')
    files = sorted(job['files'], key=lambda f: [part.encode() for part in f['path'].split('/')])
    total, start = sum(f['size'] for f in files), time.time()
    last = [f['path'] for f in files if f['size']][-1]
    print('%s: %.1f GB in %d files' % (job['repo'], total / 1e9, len(files)), flush=True)
    context = multiprocessing.get_context('fork' if os.name == 'posix' else 'spawn')
    counter, digests, roots, pieces, shown = context.Value('Q', 0), {}, {}, {}, start
    with ProcessPoolExecutor(max(4, os.cpu_count() or 1), context, share, (counter,)) as pool:
        # Biggest first, so one large file does not run alone at the end.
        left = {pool.submit(one_file, job['repo'], job['commit'], job['piece'], f, f['path'] == last)
            for f in sorted(files, key=lambda f: -f['size'])}
        while left:
            finished, left = wait(left, 5, FIRST_COMPLETED)
            for task in finished:
                path, digest, root, v1 = task.result()
                digests[path], roots[path], pieces[path] = digest, root, v1
            if time.time() - shown > 60:
                shown = time.time()
                speed = max(counter.value / (shown - start), 1)
                print('  %d%%, %.0f MB/s, about %d min left' % (100 * counter.value / total, speed / 1e6, (total - counter.value) / speed / 60), flush=True)
    info = torrent(job, files, roots, pieces)
    print('Read everything in %d s' % (time.time() - start))
    print('RESULT ' + json.dumps({'repo': job['repo'], 'commit': job['commit'], 'piece': job['piece'],
        'files': [{'path': f['path'], 'size': f['size'], 'sha256': digests[f['path']]} for f in files],
        'v1': hashlib.sha1(info).hexdigest(), 'v2': hashlib.sha256(info).hexdigest()}), flush=True)

if __name__ == '__main__':
    check(json.loads(sys.argv[1]))
