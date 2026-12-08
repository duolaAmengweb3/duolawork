#!/usr/bin/env python3
"""Read-only directory permissions probe for SSH forced-command runtimes."""
import base64
import json
import os
import sys


def probe(payload):
    if len(payload) > 65536:
        raise ValueError('Probe request exceeds the supported size')
    raw = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    directories = raw.get('paths')
    if not isinstance(directories, list) or len(directories) > 201:
        raise ValueError('Probe request must contain at most 201 directories')
    accessible = [
        isinstance(directory, str)
        and os.path.isabs(directory)
        and '\x00' not in directory
        and os.path.isdir(directory)
        and os.access(directory, os.R_OK | os.W_OK | os.X_OK)
        for directory in directories
    ]
    return {'accessible': accessible}


if __name__ == '__main__':
    try:
        print(json.dumps(probe(sys.argv[1])))
    except (ValueError, KeyError, IndexError, TypeError):
        sys.exit(2)
