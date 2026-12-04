"""Back up and restore declared provider ZIP parts without any browser or network."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import uuid
import zipfile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def private_root(root):
    root = Path(root).resolve()
    require(not any((p / '.git').exists() for p in [root, *root.parents]), 'Private storage must be outside Git')
    return root


def part_names(manifest):
    require(manifest.get('version') == '1.0', 'Unsupported provider manifest version')
    require(isinstance(manifest.get('data_files'), list), 'Provider file listing unavailable')
    names = []

    def visit(value):
        if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*\.zip', value):
            require(value.split('.')[0].upper() not in {'CON', 'PRN', 'AUX', 'NUL', *['COM' + str(i) for i in range(1, 10)], *['LPT' + str(i) for i in range(1, 10)]}, 'Reserved part filename')
            names.append(value)
        elif isinstance(value, dict):
            for child in value.values():
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(manifest['data_files'])
    require(names and len({name.casefold() for name in names}) == len(names), 'Missing or duplicate declared ZIP names')
    require(type(manifest.get('total_files')) is int and manifest['total_files'] == len(names), 'Declared part count mismatch')
    created = datetime.fromisoformat(manifest['created_at'].replace('Z', '+00:00'))
    require(created.tzinfo is not None, 'Provider timestamp needs a timezone')
    return sorted(names)


def members(path):
    result, seen, total = [], set(), 0
    with zipfile.ZipFile(path) as archive:
        require(len(archive.infolist()) <= 100000, 'ZIP entry limit exceeded')
        for item in archive.infolist():
            name = item.orig_filename
            parts = PurePosixPath(name).parts
            require(name and not name.startswith('/') and '\\' not in name and ':' not in name and '\x00' not in name and '..' not in parts, 'Unsafe ZIP member path')
            require(not stat.S_ISLNK(item.external_attr >> 16), 'ZIP symlinks refused')
            key = name.rstrip('/').casefold()
            require(key not in seen, 'Duplicate ZIP member path')
            seen.add(key)
            if item.is_dir():
                continue
            total += item.file_size
            require(total <= 20 * 1024**3, 'ZIP expanded size limit exceeded')
            value, length = hashlib.sha256(), 0
            with archive.open(item) as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    value.update(block)
                    length += len(block)
            # Reading every member through ZipFile also validates its CRC.
            require(length == item.file_size, 'ZIP member length mismatch')
            result.append({'path': name, 'bytes': length, 'sha256': value.hexdigest()})
    return result


def put(root, source):
    require(source.is_file() and not source.is_symlink(), 'Source part missing or symlinked')
    objects = root / 'objects'
    objects.mkdir(parents=True, exist_ok=True)
    temporary = objects / (str(uuid.uuid4()) + '.tmp')
    before = source.stat()
    try:
        with source.open('rb') as original, temporary.open('xb') as target:
            os.chmod(temporary, 0o600)
            shutil.copyfileobj(original, target, 1024 * 1024)
            target.flush()
            os.fsync(target.fileno())
        after = source.stat()
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns), 'Source changed during capture')
        sha = digest(temporary)
        destination = objects / sha
        try:
            os.link(temporary, destination)
        except FileExistsError:
            require(digest(destination) == sha, 'Existing object is corrupt')
        require(digest(destination) == sha, 'Object readback mismatch')
        return {'sha256': sha, 'bytes': before.st_size}
    finally:
        temporary.unlink(missing_ok=True)


def object_path(root, ref):
    require(re.fullmatch('[a-f0-9]{64}', ref.get('sha256', '')), 'Invalid object reference')
    path = root / 'objects' / ref['sha256']
    require(not path.is_symlink() and path.stat().st_size == ref['bytes'] and digest(path) == ref['sha256'], 'Object integrity failure')
    return path


def verify(root, run):
    root = private_root(root)
    require(re.fullmatch('[a-f0-9]{64}', run), 'Invalid package ID')
    receipt = json.loads((root / 'packages' / (run + '.json')).read_text(encoding='utf-8'))
    require(receipt['schemaVersion'] == 1 and receipt['acquisition'] == 'local-provider-package', 'Invalid package receipt')
    manifest = json.loads(object_path(root, receipt['manifest']).read_text(encoding='utf-8-sig'))
    names = part_names(manifest)
    require([part['name'] for part in receipt['parts']] == names, 'Package part coverage mismatch')
    identity = receipt['manifest']['sha256'] + ''.join(part['sha256'] for part in receipt['parts'])
    require(hashlib.sha256(identity.encode()).hexdigest() == run, 'Package identity mismatch')
    count = 0
    for part in receipt['parts']:
        found = members(object_path(root, part))
        require(found == part['members'], 'ZIP member inventory mismatch')
        count += len(found)
    return {'state': 'verified', 'packageId': run, 'parts': len(names), 'files': count,
            'providerCreatedAt': manifest['created_at'], 'freshCollection': False,
            'coverage': 'all manifest-declared package bytes; provider-side omissions unknown'}


def capture(manifest_path, parts_directory, root):
    root = private_root(root)
    manifest_path, parts_directory = Path(manifest_path), Path(parts_directory).resolve()
    manifest_ref = put(root, manifest_path)
    manifest = json.loads(object_path(root, manifest_ref).read_text(encoding='utf-8-sig'))
    parts = []
    for name in part_names(manifest):
        ref = put(root, parts_directory / name)
        parts.append({'name': name, **ref, 'members': members(object_path(root, ref))})
    identity = manifest_ref['sha256'] + ''.join(part['sha256'] for part in parts)
    run = hashlib.sha256(identity.encode()).hexdigest()
    receipt = {'schemaVersion': 1, 'acquisition': 'local-provider-package', 'packageId': run,
               'capturedAt': datetime.now(timezone.utc).isoformat(), 'providerCreatedAt': manifest['created_at'],
               'manifest': manifest_ref, 'parts': parts, 'providerHashAuthentication': False}
    destination = root / 'packages' / (run + '.json')
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(str(uuid.uuid4()) + '.tmp')
    try:
        with temporary.open('x', encoding='utf-8') as stream:
            os.chmod(temporary, 0o600)
            json.dump(receipt, stream, ensure_ascii=False, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temporary, destination)
        except FileExistsError:
            pass  # Deterministic ID: reverify the earlier receipt, preserving its capture time.
    finally:
        temporary.unlink(missing_ok=True)
    return verify(root, run)


def restore(root, run, destination):
    root, destination = private_root(root), private_root(destination)
    require(root != destination and root not in destination.parents and destination not in root.parents, 'Restore must be separate from storage')
    result = verify(root, run)
    receipt = json.loads((root / 'packages' / (run + '.json')).read_text(encoding='utf-8'))
    destination.mkdir()  # Exclusive: never overwrite an existing folder.
    original = destination / 'originals'
    original.mkdir()
    for name, ref in [('manifest.json', receipt['manifest']), *[(part['name'], part) for part in receipt['parts']]]:
        output = original / name
        with object_path(root, ref).open('rb') as source, output.open('xb') as target:
            os.chmod(output, 0o600)
            shutil.copyfileobj(source, target, 1024 * 1024)
        require(digest(output) == ref['sha256'], 'Restore readback mismatch')
    restored = capture(original / 'manifest.json', original, destination / 'verified-store')
    require(restored['packageId'] == run, 'Restored package identity mismatch')
    return {**result, 'state': 'restored'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['capture', 'verify', 'restore'])
    parser.add_argument('--store', required=True)
    parser.add_argument('--manifest')
    parser.add_argument('--parts')
    parser.add_argument('--run')
    parser.add_argument('--destination')
    args = parser.parse_args()
    if args.command == 'capture':
        require(args.manifest and args.parts, 'Capture requires a manifest and parts directory')
        return capture(args.manifest, args.parts, args.store)
    require(args.run, 'A package ID is required')
    if args.command == 'restore':
        require(args.destination, 'Restore requires a new destination')
        return restore(args.store, args.run, args.destination)
    return verify(args.store, args.run)


if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except Exception:
        print('Package operation failed; no completion claimed. Originals retained.', file=sys.stderr)
        sys.exit(1)
