#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Zero-dependency AWS SigV4 S3 client for Cloudflare R2 (Python stdlib only).

Env vars (or .env.local):
  R2_ENDPOINT          e.g. https://<account_id>.r2.cloudflarestorage.com
  R2_ACCESS_KEY_ID     R2 API Token Access Key ID
  R2_SECRET_ACCESS_KEY R2 API Token Secret Access Key
  R2_BUCKET_NAME       default: aqi-vibe-history

CLI usage:
  python scripts/r2_client.py upload-all [--skip-existing] [--workers 12]
  python scripts/r2_client.py verify
"""

import argparse
import datetime
import glob
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')


def _load_dotenv_file(path):
    vals = {}
    if not os.path.exists(path):
        return vals
    with open(path, 'r', encoding='utf-8') as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith('#') or '=' not in s:
                continue
            k, v = s.split('=', 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def load_r2_config():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    dotenv = {}
    for fn in ('.env.local', '.dev.vars'):
        dotenv.update(_load_dotenv_file(os.path.join(repo_root, fn)))
        dotenv.update(_load_dotenv_file(fn))

    def get_val(name, default=''):
        return (os.environ.get(name) or dotenv.get(name) or default).strip()

    endpoint = get_val('R2_ENDPOINT').rstrip('/')
    account_id = get_val('R2_ACCOUNT_ID') or get_val('CLOUDFLARE_ACCOUNT_ID')
    if not endpoint and account_id:
        endpoint = f'https://{account_id}.r2.cloudflarestorage.com'

    access_key = get_val('R2_ACCESS_KEY_ID')
    secret_key = get_val('R2_SECRET_ACCESS_KEY')
    bucket = get_val('R2_BUCKET_NAME', 'aqi-vibe-history')

    if not endpoint or not access_key or not secret_key:
        raise RuntimeError(
            'Missing R2 credentials. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY '
            'in environment variables or .env.local.'
        )
    return endpoint, access_key, secret_key, bucket


class R2Client:
    def __init__(self, endpoint, access_key, secret_key, bucket, region='auto'):
        parsed = urllib.parse.urlparse(endpoint)
        if not parsed.scheme or not parsed.netloc:
            raise ValueError(f'Invalid R2_ENDPOINT: {endpoint}')
        # Normalize if user accidentally appended /<bucket> to endpoint URL
        base_path = parsed.path.rstrip('/')
        if base_path == f'/{bucket}':
            base_path = ''
        self.scheme = parsed.scheme
        self.host = parsed.netloc
        self.base_path = base_path
        self.access_key = access_key
        self.secret_key = secret_key
        self.bucket = bucket
        self.region = region
        self.service = 's3'

    @classmethod
    def from_env(cls):
        endpoint, ak, sk, bucket = load_r2_config()
        return cls(endpoint, ak, sk, bucket)

    def _sign(self, key_bytes, msg):
        return hmac.new(key_bytes, msg.encode('utf-8'), hashlib.sha256).digest()

    def _signing_key(self, date_stamp):
        k_date = self._sign(('AWS4' + self.secret_key).encode('utf-8'), date_stamp)
        k_region = self._sign(k_date, self.region)
        k_service = self._sign(k_region, self.service)
        return self._sign(k_service, 'aws4_request')

    def _request(self, method, key='', query_params=None, body=b'', content_type=None, timeout=30, retries=3):
        quoted_key = urllib.parse.quote(key.lstrip('/'), safe='/~-_.')
        canonical_uri = f'{self.base_path}/{self.bucket}'
        if quoted_key:
            canonical_uri = f'{canonical_uri}/{quoted_key}'

        params = sorted((query_params or {}).items())
        canonical_querystring = '&'.join(
            f"{urllib.parse.quote(str(k), safe='~-_.')}={urllib.parse.quote(str(v), safe='~-_.')}"
            for k, v in params
        )

        payload_hash = hashlib.sha256(body).hexdigest()
        url = f'{self.scheme}://{self.host}{canonical_uri}'
        if canonical_querystring:
            url = f'{url}?{canonical_querystring}'

        last_err = None
        for attempt in range(retries):
            # Re-sign inside each retry attempt so stalled attempts never suffer SigV4 clock skew
            now = datetime.datetime.now(datetime.timezone.utc)
            amz_date = now.strftime('%Y%m%dT%H%M%SZ')
            date_stamp = now.strftime('%Y%m%d')

            headers_to_sign = {
                'host': self.host,
                'x-amz-content-sha256': payload_hash,
                'x-amz-date': amz_date,
            }
            if content_type:
                headers_to_sign['content-type'] = content_type

            sorted_header_keys = sorted(headers_to_sign.keys())
            canonical_headers = ''.join(f'{k}:{headers_to_sign[k]}\n' for k in sorted_header_keys)
            signed_headers = ';'.join(sorted_header_keys)

            canonical_request = '\n'.join([
                method,
                canonical_uri,
                canonical_querystring,
                canonical_headers,
                signed_headers,
                payload_hash,
            ])

            credential_scope = f'{date_stamp}/{self.region}/{self.service}/aws4_request'
            string_to_sign = '\n'.join([
                'AWS4-HMAC-SHA256',
                amz_date,
                credential_scope,
                hashlib.sha256(canonical_request.encode('utf-8')).hexdigest(),
            ])

            signing_key = self._signing_key(date_stamp)
            signature = hmac.new(signing_key, string_to_sign.encode('utf-8'), hashlib.sha256).hexdigest()

            auth_header = (
                f'AWS4-HMAC-SHA256 Credential={self.access_key}/{credential_scope}, '
                f'SignedHeaders={signed_headers}, Signature={signature}'
            )

            req_headers = {
                'Authorization': auth_header,
                'x-amz-content-sha256': payload_hash,
                'x-amz-date': amz_date,
                'User-Agent': 'aqi-vibe-r2-sync/1.0',
            }
            if content_type:
                req_headers['Content-Type'] = content_type

            retry_after_sec = None
            try:
                req = urllib.request.Request(
                    url,
                    data=body if method in ('PUT', 'POST') else None,
                    headers=req_headers,
                    method=method,
                )
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return resp.status, resp.read(), dict(resp.headers)
            except urllib.error.HTTPError as e:
                # Only treat 404 as missing object on GET/HEAD; PUT/POST 404 (e.g. NoSuchBucket) MUST raise!
                if e.code == 404 and method in ('GET', 'HEAD'):
                    return 404, b'', {}
                err_body = e.read().decode('utf-8', errors='ignore')[:300]
                last_err = RuntimeError(f'R2 {method} {key} HTTP {e.code}: {err_body}')
                if e.code in (400, 401, 403, 404):
                    raise last_err
                ra = e.headers.get('Retry-After') if e.headers else None
                if ra and ra.isdigit():
                    retry_after_sec = min(30, int(ra))
            except Exception as e:
                last_err = e
            if attempt < retries - 1:
                delay = retry_after_sec if retry_after_sec is not None else 1.5 * (attempt + 1)
                time.sleep(delay)
        raise last_err

    def get_bytes(self, key):
        status, data, _ = self._request('GET', key=key)
        if status == 404:
            return None
        return data

    def get_json(self, key):
        raw = self.get_bytes(key)
        if raw is None:
            return None
        return json.loads(raw.decode('utf-8'))

    def put_bytes(self, key, data, content_type='application/json; charset=utf-8'):
        status, _, _ = self._request('PUT', key=key, body=data, content_type=content_type)
        if status not in (200, 201, 204):
            raise RuntimeError(f'R2 PUT {key} unexpected HTTP {status}')

    def put_json(self, key, obj):
        raw = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        self.put_bytes(key, raw)
        return len(raw)

    def list_keys(self, prefix=''):
        keys = []
        token = None
        while True:
            qp = {'list-type': '2', 'max-keys': '1000'}
            if prefix:
                qp['prefix'] = prefix
            if token:
                qp['continuation-token'] = token
            status, data, _ = self._request('GET', key='', query_params=qp)
            if status != 200:
                raise RuntimeError(f'R2 list_keys failed with HTTP {status} (bucket="{self.bucket}")')
            root = ET.fromstring(data)
            ns = ''
            if root.tag.startswith('{'):
                ns = root.tag.split('}')[0] + '}'
            for elem in root.findall(f'{ns}Contents'):
                k_el = elem.find(f'{ns}Key')
                if k_el is not None and k_el.text:
                    keys.append(k_el.text)
            trunc = root.find(f'{ns}IsTruncated')
            if trunc is not None and trunc.text == 'true':
                nt = root.find(f'{ns}NextContinuationToken')
                token = nt.text if nt is not None else None
                if not token:
                    break
            else:
                break
        return keys


def cmd_upload_all(skip_existing=False, workers=12):
    client = R2Client.from_env()
    existing = set(client.list_keys()) if skip_existing else set()
    if skip_existing:
        print(f'[*] Found {len(existing)} existing objects in R2 bucket "{client.bucket}".')

    tasks = []
    for path in sorted(glob.glob('public/data/history/*.json')):
        key = f'history/{os.path.basename(path)}'
        if key not in existing:
            tasks.append((path, key))

    for local_path, r2_key in (
        ('public/data/history_summary.json', 'history_summary.json'),
        ('data/processed/history_index.json', 'history_index.json'),
    ):
        if os.path.exists(local_path) and r2_key not in existing:
            tasks.append((local_path, r2_key))

    if not tasks:
        print('[✓] All local archive files are already present in R2.')
        return

    total_bytes = sum(os.path.getsize(p) for p, _ in tasks)
    print(f'[*] Uploading {len(tasks)} files ({total_bytes / (1024 * 1024):.2f} MB) to R2 bucket "{client.bucket}" with {workers} workers...')
    t0 = time.time()
    done = 0
    failed = []

    def _upload_one(item):
        local_path, r2_key = item
        with open(local_path, 'rb') as f:
            payload = f.read()
        client.put_bytes(r2_key, payload)
        return r2_key, len(payload)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_upload_one, item): item for item in tasks}
        for fut in as_completed(futs):
            item = futs[fut]
            try:
                fut.result()
                done += 1
                if done % 100 == 0 or done == len(tasks):
                    print(f'    [{done}/{len(tasks)}] uploaded ({time.time() - t0:.1f}s)')
            except Exception as err:
                failed.append((item[1], str(err)))
                print(f'[!] Failed {item[1]}: {err}')

    if failed:
        print(f'[!] {len(failed)} uploads failed! Re-run with --skip-existing to retry.')
        sys.exit(1)
    print(f'[✓] Uploaded all {done} files to R2 in {time.time() - t0:.1f}s!')


def cmd_verify():
    client = R2Client.from_env()
    keys = client.list_keys()
    hist_keys = [k for k in keys if k.startswith('history/') and k.endswith('.json')]
    has_summary = 'history_summary.json' in keys
    has_index = 'history_index.json' in keys
    print(f'[*] R2 bucket "{client.bucket}": {len(keys)} total objects ({len(hist_keys)} city histories, summary={has_summary}, index={has_index})')
    bj = client.get_json('history/cn-beijing.json')
    if bj:
        cst_tz = datetime.timezone(datetime.timedelta(hours=8))
        cur_year = datetime.datetime.now(cst_tz).year
        all_dates = sorted(bj.get('daily', {}).keys())
        cur_year_dates = [d for d in all_dates if d.startswith(f'{cur_year}-')]
        latest_overall = all_dates[-1] if all_dates else 'none'
        if cur_year_dates:
            print(
                f'[✓] Sample check history/cn-beijing.json: {cur_year} days={len(cur_year_dates)} '
                f'({cur_year_dates[0]} -> {cur_year_dates[-1]}), total={len(all_dates)}'
            )
        else:
            print(
                f'[✓] Sample check history/cn-beijing.json: {cur_year} days=0, '
                f'latest={latest_overall}, total={len(all_dates)}'
            )
    else:
        print('[!] Missing history/cn-beijing.json in R2!')
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description='Cloudflare R2 S3 client for AQI Vibe historical archive')
    sub = parser.add_subparsers(dest='cmd', required=True)
    up = sub.add_parser('upload-all', help='Upload all local history JSONs + summary + index to R2')
    up.add_argument('--skip-existing', action='store_true', help='Skip keys already present in R2')
    up.add_argument('--workers', type=int, default=12, help='Concurrent upload threads')
    sub.add_parser('verify', help='Verify R2 bucket completeness')
    args = parser.parse_args()

    if args.cmd == 'upload-all':
        cmd_upload_all(skip_existing=args.skip_existing, workers=args.workers)
    elif args.cmd == 'verify':
        cmd_verify()


if __name__ == '__main__':
    main()
