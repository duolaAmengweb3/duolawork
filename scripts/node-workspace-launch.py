#!/usr/bin/env python3
"""Launch the fixed SSH runtime in the workspace selected by the control plane.

The SSH forced command supplies the executable and profile arguments. The request
can select a directory only; it cannot supply an executable, shell or arguments.
Git ownership exceptions apply to this process and its children, never globally.
"""
import base64
import json
import os
import pathlib
import sys


def workspace_environment(payload):
    if len(payload) > 16384:
        raise ValueError('Workspace request is too large')
    request = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    directory = request['path']
    if not isinstance(directory, str) or not os.path.isabs(directory) or '\x00' in directory:
        raise ValueError('Workspace must be an absolute directory')
    directory = pathlib.Path(directory).resolve(strict=True)
    if not directory.is_dir() or not os.access(directory, os.R_OK | os.W_OK | os.X_OK):
        raise ValueError('Runtime account cannot access the selected directory')
    environment = os.environ.copy()
    for candidate in (directory, *directory.parents):
        if not (candidate / '.git').exists():
            continue
        count = int(environment.get('GIT_CONFIG_COUNT', '0'))
        if count < 0 or count > 32:
            raise ValueError('Invalid inherited Git configuration')
        environment[f'GIT_CONFIG_KEY_{count}'] = 'safe.directory'
        environment[f'GIT_CONFIG_VALUE_{count}'] = str(candidate)
        environment['GIT_CONFIG_COUNT'] = str(count + 1)
        break
    return directory, environment


if __name__ == '__main__':
    try:
        directory, environment = workspace_environment(sys.argv[1])
        executable = sys.argv[2]
        if not os.path.isabs(executable):
            raise ValueError('A fixed absolute runtime executable is required')
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        sys.exit(2)
    os.chdir(directory)
    os.execve(executable, [executable, *sys.argv[3:]], environment)
