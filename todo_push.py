#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["pywebpush>=2.0", "py-vapid>=1.9"]
# ///
"""Web Push for TODO, run as a subprocess so the server itself keeps no third-party dependencies.

  todo_push.py keys PATH        create VAPID keys (private PEM + public application-server key) at PATH
  todo_push.py send < job.json  job: {vapid, subject, payload, subscriptions:[...]}; prints per-endpoint results
"""
import base64
import json
import sys


def keys(path):
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid
    vapid = Vapid()
    vapid.generate_keys()
    private = vapid.private_pem().decode()
    raw = vapid.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    public = base64.urlsafe_b64encode(raw).rstrip(b'=').decode()
    with open(path, 'x', encoding='utf-8') as f:
        json.dump({'private': private, 'public': public}, f)


def send():
    from py_vapid import Vapid
    from pywebpush import WebPushException, webpush
    job = json.load(sys.stdin)
    vapid = Vapid.from_pem(job['vapid']['private'].encode())
    out = []
    for sub in job['subscriptions']:
        try:
            response = webpush({'endpoint': sub['endpoint'], 'keys': sub['keys']}, json.dumps(job['payload']),
                               vapid_private_key=vapid, vapid_claims={'sub': job['subject']}, ttl=6 * 3600,
                               headers={'Urgency': 'high'}, timeout=20)
            out.append({'endpoint': sub['endpoint'], 'name': sub.get('name'), 'status': response.status_code})
        except WebPushException as error:
            status = error.response.status_code if error.response is not None else 0
            out.append({'endpoint': sub['endpoint'], 'name': sub.get('name'), 'status': status, 'error': str(error)[:200]})
        except Exception as error:
            out.append({'endpoint': sub['endpoint'], 'name': sub.get('name'), 'status': 0, 'error': str(error)[:200]})
    print(json.dumps(out))


if __name__ == '__main__':
    if sys.argv[1] == 'keys':
        keys(sys.argv[2])
    else:
        send()
